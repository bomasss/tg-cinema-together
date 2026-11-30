import 'dotenv/config';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

const BOT_TOKEN = process.env.BOT_TOKEN?.trim();
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || '').replace(/^@/, '').trim();
const ADMIN_ID = (process.env.ADMIN_ID || '').trim();
const TG_API_ID = (process.env.TG_API_ID || '').trim();
const TG_API_HASH = (process.env.TG_API_HASH || '').trim();
const GITHUB_TOKEN = process.env.GITHUB_TOKEN?.trim();
const RENDER_API_KEY = process.env.RENDER_API_KEY?.trim();
const REPO_NAME = process.env.REPO_NAME?.trim() || 'tg-cinema-together';

async function ghApi(endpoint, method = 'GET', body = undefined) {
  const res = await fetch(`https://api.github.com${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'tg-cinema-deployer',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { ok: res.ok, status: res.status, data: json };
}

async function renderApi(endpoint, method = 'GET', body = undefined) {
  const res = await fetch(`https://api.render.com/v1${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${RENDER_API_KEY}`,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { ok: res.ok, status: res.status, data: json };
}

async function main() {
  if (!BOT_TOKEN || !GITHUB_TOKEN || !RENDER_API_KEY) {
    console.error('Missing required env vars: BOT_TOKEN, GITHUB_TOKEN, RENDER_API_KEY');
    process.exit(1);
  }

  // 1. Validate Telegram Bot Token
  console.log('1/7 Checking Telegram Bot token...');
  const tgMeRes = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/getMe`).then((r) => r.json());
  if (!tgMeRes.ok) {
    throw new Error(`Invalid BOT_TOKEN: ${tgMeRes.description}`);
  }
  const botUsername = tgMeRes.result.username;
  console.log(`    Bot verified: @${botUsername}`);

  // 2. Check GitHub identity & create private backup Gist
  console.log('2/7 Checking GitHub account & state storage...');
  const ghUserRes = await ghApi('/user');
  if (!ghUserRes.ok) {
    throw new Error(`Invalid GITHUB_TOKEN: ${JSON.stringify(ghUserRes.data)}`);
  }
  const ghOwner = ghUserRes.data.login;
  const ownerLower = ghOwner.toLowerCase();
  console.log(`    GitHub user: ${ghOwner}`);

  let gistId = process.env.STATE_GIST_ID?.trim() || '';
  if (!gistId) {
    const gistRes = await ghApi('/gists', 'POST', {
      description: 'Telegram Cinema Together persistent room state',
      public: false,
      files: {
        'cinema-state.json': {
          content: JSON.stringify(
            {
              adminId: ADMIN_ID ? Number(ADMIN_ID) : null,
              adminUsername: ADMIN_USERNAME || null,
              subscribers: [],
              playlist: [],
              currentVideoId: null,
              playback: { isPlaying: false, baseTime: 0, updatedAt: Date.now(), playbackRate: 1, allowPartnerPause: true },
              messages: [],
            },
            null,
            2
          ),
        },
      },
    });
    if (gistRes.ok && gistRes.data?.id) {
      gistId = gistRes.data.id;
      console.log(`    Created persistent state Gist: ${gistId}`);
    }
  }

  // 3. Create or verify GitHub repo
  console.log(`3/7 Preparing GitHub repository ${ghOwner}/${REPO_NAME}...`);
  const existingRepo = await ghApi(`/repos/${ghOwner}/${REPO_NAME}`);
  if (!existingRepo.ok) {
    const created = await ghApi('/user/repos', 'POST', {
      name: REPO_NAME,
      description: 'Watch movies & series together in Telegram Mini App',
      private: false,
      auto_init: false,
    });
    if (!created.ok) {
      throw new Error(`Failed creating GitHub repo: ${JSON.stringify(created.data)}`);
    }
  }

  // 4. Discover Render ownerId & anticipate service URL
  console.log('4/7 Checking Render account...');
  const ownersRes = await renderApi('/owners?limit=10');
  if (!ownersRes.ok || !Array.isArray(ownersRes.data) || !ownersRes.data.length) {
    throw new Error(`Failed reading Render owners: ${JSON.stringify(ownersRes.data)}`);
  }
  const ownerId = ownersRes.data[0].owner?.id || ownersRes.data[0].id;
  const serviceName = `tg-cinema-${botUsername.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`.slice(0, 38);

  // Enable GitHub Pages URL
  const pagesUrl = `https://${ownerLower}.github.io/${REPO_NAME}/`;

  // 5. Push repository to trigger GHCR Docker build + GitHub Pages
  console.log('5/7 Pushing source code to GitHub...');
  pushGitRepo(ghOwner, REPO_NAME, GITHUB_TOKEN);

  // Enable GitHub Pages with workflow build_type
  await ghApi(`/repos/${ghOwner}/${REPO_NAME}/pages`, 'POST', {
    build_type: 'workflow',
  });

  // Wait for GitHub Actions Docker build to finish
  console.log('6/7 Waiting for GitHub Actions image build...');
  await waitForWorkflowSuccess(ghOwner, REPO_NAME);

  // Ensure Render has GHCR pull credentials in case GHCR defaults package visibility to private
  let registryCredentialId = undefined;
  const credsList = await renderApi('/registrycredentials?limit=20');
  if (credsList.ok && Array.isArray(credsList.data)) {
    for (const c of credsList.data) {
      const cred = c.registryCredential || c;
      if (cred.name === 'ghcr-cinema-creds') {
        registryCredentialId = cred.id;
        break;
      }
    }
  }
  if (!registryCredentialId) {
    const createCred = await renderApi('/registrycredentials', 'POST', {
      ownerId,
      name: 'ghcr-cinema-creds',
      registry: 'GITHUB',
      username: ghOwner,
      authToken: GITHUB_TOKEN,
    });
    if (createCred.ok) {
      registryCredentialId = (createCred.data.registryCredential || createCred.data)?.id;
    }
  }

  // 6. Create or update Render Free Web Service
  console.log('7/7 Provisioning Render Free Web Service...');
  const listSvc = await renderApi('/services?limit=20');
  let existingSvc = null;
  if (listSvc.ok && Array.isArray(listSvc.data)) {
    for (const item of listSvc.data) {
      const svc = item.service || item;
      if (svc.name === serviceName) {
        existingSvc = svc;
        break;
      }
    }
  }

  const imagePath = `ghcr.io/${ownerLower}/tg-cinema-together:latest`;
  let backendUrl = existingSvc?.serviceDetails?.url || '';

  if (!existingSvc) {
    const createRes = await renderApi('/services', 'POST', {
      type: 'web_service',
      name: serviceName,
      ownerId,
      autoDeploy: 'yes',
      serviceDetails: {
        runtime: 'image',
        plan: 'free',
        image: {
          ownerId,
          imagePath,
          ...(registryCredentialId ? { registryCredentialId } : {}),
        },
      },
    });
    if (!createRes.ok) {
      throw new Error(`Render create service failed: ${JSON.stringify(createRes.data)}`);
    }
    const createdSvc = createRes.data.service || createRes.data;
    existingSvc = createdSvc;
    backendUrl = createdSvc.serviceDetails?.url || `https://${serviceName}.onrender.com`;
  }

  // Decide Mini App URL (GitHub Pages instant CDN -> falls back to Render URL directly)
  const miniAppUrl = backendUrl;
  // Write config.js pointing GitHub Pages to Render backend too
  fs.writeFileSync(
    path.join(ROOT, 'public', 'config.js'),
    `window.CINEMA_BACKEND_URL = "${backendUrl}";\n`,
    'utf8'
  );
  pushGitRepo(ghOwner, REPO_NAME, GITHUB_TOKEN);

  // Set environment variables on Render service
  const envVars = [
    { key: 'NODE_ENV', value: 'production' },
    { key: 'PORT', value: '10000' },
    { key: 'BOT_TOKEN', value: BOT_TOKEN },
    { key: 'ADMIN_USERNAME', value: ADMIN_USERNAME },
    { key: 'ADMIN_ID', value: ADMIN_ID },
    { key: 'TG_API_ID', value: TG_API_ID },
    { key: 'TG_API_HASH', value: TG_API_HASH },
    { key: 'PUBLIC_URL', value: backendUrl },
    { key: 'MINI_APP_URL', value: pagesUrl },
    { key: 'GITHUB_TOKEN', value: GITHUB_TOKEN },
    { key: 'STATE_GIST_ID', value: gistId },
  ].filter((e) => e.value !== '');

  await renderApi(`/services/${existingSvc.id}/env-vars`, 'PUT', envVars);
  await renderApi(`/services/${existingSvc.id}/deploys`, 'POST', {});

  console.log(`\nDeployment initiated!`);
  console.log(`Backend URL:  ${backendUrl}`);
  console.log(`Mini App URL: ${pagesUrl}`);
  console.log(`Telegram Bot: https://t.me/${botUsername}`);
}

function pushGitRepo(owner, repo, token) {
  const opts = { cwd: ROOT, stdio: 'pipe' };
  if (!fs.existsSync(path.join(ROOT, '.git'))) {
    execSync('git init -b main', opts);
  }
  execSync('git config user.email "cinema-bot@users.noreply.github.com"', opts);
  execSync('git config user.name "Cinema Deployer"', opts);
  execSync('git add -A', opts);
  try {
    execSync('git commit -m "Deploy Telegram Cinema Mini App"', opts);
  } catch {
    // nothing new to commit
  }
  const remoteUrl = `https://x-access-token:${token}@github.com/${owner}/${repo}.git`;
  try {
    execSync('git remote remove origin', opts);
  } catch {
    // ignore
  }
  execSync(`git remote add origin "${remoteUrl}"`, opts);
  execSync('git push -u origin main --force', opts);
}

async function waitForWorkflowSuccess(owner, repo) {
  const deadline = Date.now() + 5 * 60 * 1000;
  await new Promise((r) => setTimeout(r, 6000));

  while (Date.now() < deadline) {
    const runs = await ghApi(`/repos/${owner}/${repo}/actions/runs?per_page=1`);
    const latest = runs.data?.workflow_runs?.[0];
    if (latest) {
      if (latest.status === 'completed') {
        if (latest.conclusion === 'success') {
          console.log('    GitHub Actions build & Pages deploy succeeded!');
          return;
        }
        throw new Error(`GitHub Actions workflow failed with conclusion: ${latest.conclusion}`);
      }
      process.stdout.write('.');
    }
    await new Promise((r) => setTimeout(r, 7000));
  }
  throw new Error('Timed out waiting for GitHub Actions build');
}

main().catch((err) => {
  console.error('\n[Deploy Error]', err.message);
  process.exit(1);
});
