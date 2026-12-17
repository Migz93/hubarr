import console from 'node:console';
import process from 'node:process';
import { appendFile } from 'node:fs/promises';

const { GITHUB_REPOSITORY, GITHUB_STEP_SUMMARY, GH_TOKEN, PROMOTION_TOKEN, PREVIEW } = process.env;
const repository = `https://api.github.com/repos/${GITHUB_REPOSITORY}`;
const owner = GITHUB_REPOSITORY.split('/')[0];
const day = 24 * 60 * 60 * 1000;
const now = Date.now();
const start = '<!-- release-promotion:start -->';
const end = '<!-- release-promotion:end -->';

async function request(path, { method = 'GET', token = GH_TOKEN, body } = {}) {
  const response = await globalThis.fetch(repository + path, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: JSON.stringify(body),
    signal: globalThis.AbortSignal.timeout(20_000),
  });

  if (!response.ok) {
    throw new Error(`GitHub API request failed (${method} ${path}, HTTP ${response.status}).`);
  }
  return response;
}

async function* pages(path) {
  const separator = path.includes('?') ? '&' : '?';
  for (let page = 1; ; page++) {
    const response = await request(`${path}${separator}per_page=100&page=${page}`);
    yield await response.json();
    if (!response.headers.get('link')?.includes('rel="next"')) return;
  }
}

async function branchHeads() {
  return Promise.all(['main', 'develop'].map(async (branch) => {
    const response = await request(`/git/ref/heads/${branch}`);
    return (await response.json()).object.sha;
  }));
}

async function report(text) {
  console.log(text);
  if (GITHUB_STEP_SUMMARY) await appendFile(GITHUB_STEP_SUMMARY, `${text}\n`);
}

async function prepareRelease() {
  const [main, develop] = await branchHeads();
  const unpublished = new Set();
  let aheadBy;
  // Compare immutable revisions so GitHub can paginate a consistent commit range.
  for await (const comparison of pages(`/compare/${main}...${develop}`)) {
    aheadBy ??= comparison.ahead_by;
    for (const commit of comparison.commits) unpublished.add(commit.sha);
  }

  if (unpublished.size !== aheadBy) throw new Error('GitHub returned an incomplete commit comparison.');
  if (unpublished.size === 0) return report('No commits on develop are waiting for main.');

  const merged = [];
  for await (const pulls of pages('/pulls?state=closed&base=develop')) {
    merged.push(...pulls.filter((pull) => pull.merged_at));
  }
  merged.sort((a, b) => b.merged_at.localeCompare(a.merged_at));
  const waiting = merged.filter((pull) => unpublished.has(pull.merge_commit_sha));
  if (waiting.length === 0) return report('No merged pull requests on develop are waiting for main.');

  const latestMerge = merged[0].merged_at;
  const oldestWaiting = waiting.at(-1).merged_at;
  const reasons = [];
  if (waiting.length >= 8) reasons.push('at least 8 merged PRs are waiting');
  if (now - Date.parse(oldestWaiting) >= 30 * day) reasons.push('the oldest waiting PR was merged at least 30 days ago');
  if (now - Date.parse(latestMerge) >= 14 * day) reasons.push('develop has gone at least 14 days without a PR merge');

  const summary = [
    '### PRs waiting for main',
    '',
    `**${waiting.length} waiting.** Oldest waiting PR merged ${oldestWaiting.slice(0, 10)}. Most recent merge into develop ${latestMerge.slice(0, 10)}.`,
    '',
    ...waiting.slice().reverse().map((pull) => `- #${pull.number} (merged ${pull.merged_at.slice(0, 10)})`),
  ].join('\n');
  const open = await (await request(`/pulls?state=open&base=main&head=${encodeURIComponent(`${owner}:develop`)}`)).json();
  const existing = open.find((pull) => pull.head.repo?.full_name.toLowerCase() === GITHUB_REPOSITORY.toLowerCase());
  const region = [start, summary, end].join('\n');
  const managedRegion = /<!-- release-promotion:start -->[\s\S]*?<!-- release-promotion:end -->/;
  const existingBody = existing?.body ?? '';
  const mayUpdate = existing?.draft && managedRegion.test(existingBody);
  const refreshedBody = mayUpdate ? existingBody.replace(managedRegion, () => region) : existingBody;

  if (existing && !mayUpdate) return report(`Release PR #${existing.number} is already open.\n\n${summary}`);
  if (!existing && reasons.length === 0) return report(`No release threshold met.\n\n${summary}`);
  if (existing && refreshedBody === existingBody) return report(`The draft release PR #${existing.number} is current.\n\n${summary}`);

  const decision = existing ? `Update draft release PR #${existing.number}` : `Open a draft because ${reasons.join(' or ')}`;
  if (PREVIEW === 'true') return report(`Preview only. ${decision}.\n\n${summary}`);

  if (!PROMOTION_TOKEN) throw new Error('Set the Hubarr RELEASE_PROMOTION_TOKEN Actions secret with pull-request write access.');
  const [currentMain, currentDevelop] = await branchHeads();
  if (currentMain !== main || currentDevelop !== develop) {
    throw new Error('The release branches moved during this run. Re-run to check the current branches.');
  }

  let response;
  if (existing) {
    // Refresh the draft before writing so edits outside the generated section are preserved.
    const draft = await (await request(`/pulls/${existing.number}`)).json();
    const body = draft.body ?? '';
    if (draft.state !== 'open' || !draft.draft || draft.base.ref !== 'main' || draft.head.ref !== 'develop' || !managedRegion.test(body)) {
      return report(`Release PR #${existing.number} changed during this run.\n\n${summary}`);
    }

    const updatedBody = body.replace(managedRegion, () => region);
    if (updatedBody === body) return report(`The draft release PR #${existing.number} is current.\n\n${summary}`);

    response = await request(`/pulls/${existing.number}`, {
      method: 'PATCH', token: PROMOTION_TOKEN, body: { body: updatedBody },
    });
  } else {
    response = await request('/pulls', {
      method: 'POST',
      token: PROMOTION_TOKEN,
      body: {
        title: 'chore: release Hubarr from develop',
        head: 'develop',
        base: 'main',
        draft: true,
        body: [
          '## Summary',
          '',
          'Promote the accumulated Hubarr changes from develop into main.',
          '',
          `Opened because ${reasons.join(' or ')}.`,
          '',
          '## Changes',
          '',
          region,
          '',
          '## Test plan',
          '',
          '- Confirm the release version has been bumped through its own PR into develop.',
          '- Review the release diff and verify the required checks before approving the merge.',
          '',
          'Prepared by the Hubarr release promotion workflow.',
        ].join('\n'),
      },
    });
  }
  const pull = await response.json();
  await report(`${existing ? 'Updated' : 'Opened'} draft release PR #${pull.number}.\n\n${summary}`);
}

await prepareRelease();
