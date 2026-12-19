function apiUrl(repo, path) {
  return `https://api.github.com/repos/${repo}${path}`;
}

function headers(token) {
  return {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "content-type": "application/json",
  };
}

async function responseError(response, label) {
  return new Error(`${label}: ${response.status} ${(await response.text()).slice(0, 200)}`);
}

/** The open PR for a version branch, or null. */
export async function findOpenPullRequest({
  repo,
  token,
  branch,
  fetchImpl = globalThis.fetch,
}) {
  const owner = repo.split("/")[0];
  const query = new URLSearchParams({ head: `${owner}:${branch}`, base: "main", state: "open" });
  const response = await fetchImpl(apiUrl(repo, `/pulls?${query}`), {
    headers: headers(token),
  });
  if (!response.ok) throw await responseError(response, "PR lookup failed");
  const pulls = await response.json();
  if (!Array.isArray(pulls)) return null;
  return pulls.find((pull) => pull?.head?.ref === branch) ?? pulls[0] ?? null;
}

/** List a repository directory on a branch (main by default). */
export async function listDirectoryOnBranch({
  repo,
  token,
  directory,
  branch = "main",
  fetchImpl = globalThis.fetch,
}) {
  const encodedPath = directory.split("/").map(encodeURIComponent).join("/");
  const response = await fetchImpl(
    apiUrl(repo, `/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`),
    { headers: headers(token) },
  );
  if (response.status === 404) return [];
  if (!response.ok) throw await responseError(response, `directory lookup ${directory} failed`);
  const data = await response.json();
  if (!Array.isArray(data)) return [];
  return data.map((entry) => ({ name: entry.name, path: entry.path }));
}

/** Read a repository file from a branch, or null when it does not exist. */
export async function readFileFromBranch({
  repo,
  token,
  filePath,
  branch = "main",
  fetchImpl = globalThis.fetch,
}) {
  const encodedPath = filePath.split("/").map(encodeURIComponent).join("/");
  const response = await fetchImpl(
    apiUrl(repo, `/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`),
    { headers: headers(token) },
  );
  if (response.status === 404) return null;
  if (!response.ok) throw await responseError(response, `file lookup ${filePath} failed`);
  const data = await response.json();
  if (typeof data.content === "string" && data.content !== "") {
    return Buffer.from(data.content, data.encoding === "base64" ? "base64" : "utf8").toString("utf8");
  }
  /* GitHub returns content "" and encoding "none" for files above 1 MB; ours is 1.39 MB. */
  /* The Git blob API serves up to 100 MB. Empty content with no sha is a real error. */
  if (typeof data.sha !== "string" || data.sha === "") {
    throw new Error(`file ${filePath} has no content and no sha`);
  }
  const blobResponse = await fetchImpl(apiUrl(repo, `/git/blobs/${data.sha}`), {
    headers: headers(token),
  });
  if (!blobResponse.ok) throw await responseError(blobResponse, `blob lookup ${filePath} failed`);
  const blob = await blobResponse.json();
  if (typeof blob.content !== "string") throw new Error(`blob ${data.sha} has no content`);
  return Buffer.from(blob.content, blob.encoding === "base64" ? "base64" : "utf8").toString("utf8");
}

/** Whether a file already exists on a branch (main by default). */
export async function fileExistsOnBranch({
  repo,
  token,
  filePath,
  branch = "main",
  fetchImpl = globalThis.fetch,
}) {
  const encodedPath = filePath.split("/").map(encodeURIComponent).join("/");
  const response = await fetchImpl(
    apiUrl(repo, `/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`),
    { headers: headers(token) },
  );
  if (response.status === 404) return false;
  if (!response.ok) throw await responseError(response, `contents lookup ${filePath} failed`);
  return true;
}

/**
 * Create a PR, or return the already-open PR for the same branch. GitHub
 * returns 422 for "A pull request already exists"; that is success for an
 * idempotent hourly watcher, not a failed run.
 */
export async function createOrReusePullRequest({
  repo,
  token,
  branch,
  title,
  body,
  fetchImpl = globalThis.fetch,
}) {
  const response = await fetchImpl(apiUrl(repo, "/pulls"), {
    method: "POST",
    headers: headers(token),
    body: JSON.stringify({ title, head: branch, base: "main", body }),
  });
  if (response.ok) {
    return { created: true, pr: await response.json() };
  }
  const text = (await response.text()).slice(0, 200);
  const existing = await findOpenPullRequest({ repo, token, branch, fetchImpl }).catch(() => null);
  if (existing) return { created: false, pr: existing };
  throw new Error(`PR creation failed: ${response.status} ${text}`);
}
