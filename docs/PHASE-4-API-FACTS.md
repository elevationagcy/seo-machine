# Phase 4a: outside-API facts, as read from the official documentation

Read by the coordinator on 29-30 December 2026 through the web-fetch tool, which served stored copies dated between 30 October and 26 December 2026 (noted per page). Code that relies on a fact cites the URL and "read 2026-12-29". Anything not listed here is **not confirmed**: do not rely on it.

## GitHub REST (base https://api.github.com; send `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28`, `Authorization: Bearer <token>`)

Fine-grained token permissions are given per endpoint.

| Call | Permission | Facts |
|---|---|---|
| `GET /repos/{o}/{r}/git/ref/{ref}` | Contents: read | `ref` is `heads/<branch>`. 200 with `object.sha`, `object.type`; 404 when the ref does not exist; 409. https://docs.github.com/en/rest/git/refs |
| `POST /repos/{o}/{r}/git/refs` | Contents: write | Body `ref` must be fully qualified (`refs/heads/<name>`), `sha` required. 201; 409; 422. Same page. |
| `PATCH /repos/{o}/{r}/git/refs/{ref}` | Contents: write | Body `sha` required, `force` default false (must be a fast-forward). 200; 409; 422. Same page. |
| `DELETE /repos/{o}/{r}/git/refs/{ref}` | Contents: write | 204; 409; 422 (also for an attempt to delete the default branch). Same page. |
| `POST /repos/{o}/{r}/git/blobs` | Contents: write | Body `content`, `encoding` `utf-8` (default) or `base64`. 201 with `sha`. https://docs.github.com/en/rest/git/blobs |
| `GET /repos/{o}/{r}/git/blobs/{sha}` | Contents: read | Up to 100 MB. Default media type returns base64 `content`. Same page. |
| `POST /repos/{o}/{r}/git/trees` | Contents: write | Body `base_tree` (SHA of the tree to start from; without it unlisted files are deleted) and `tree[]` entries `{ path, mode, type, sha | content }`; modes `100644` file, `100755` executable, `040000` subdirectory, `160000` submodule, `120000` symlink; types `blob`, `tree`, `commit`. `sha: null` deletes the file; "Returns an error if you try to delete a file that does not exist." Use `sha` or `content`, not both. 201 with `sha`; 403; 404; 409; 422. https://docs.github.com/en/rest/git/trees |
| `GET /repos/{o}/{r}/git/trees/{tree_sha}?recursive=1` | Contents: read | `tree_sha` may be a SHA or a branch name. Recursive limit 100,000 entries and 7 MB; `truncated: true` means fetch subtrees one at a time. Same page. |
| `POST /repos/{o}/{r}/git/commits` | Contents: write | Body `message`, `tree`, `parents[]` (full SHAs); author defaults to the authenticated user. 201 with `sha`, `tree.sha`; 404; 409; 422. https://docs.github.com/en/rest/git/commits |
| `GET /repos/{o}/{r}/git/commits/{sha}` | Contents: read | 200 with `sha`, `tree.sha`, `parents`. Same page. |
| `GET /repos/{o}/{r}/contents/{path}?ref=` | Contents: read | `ref` a commit, branch or tag; default is the default branch. File: `type: "file"`, `encoding: "base64"`, `content`, `sha`, `size`. Up to 1 MB fully supported; 1 to 100 MB only with the `raw` or `object` media types. 404 when missing. A directory returns an array (limit 1,000). https://docs.github.com/en/rest/repos/contents |
| `POST /repos/{o}/{r}/pulls` | Pull requests: write | Body `title`, `head`, `base` (an existing branch), `body`, `draft`. 201; 403; 422. https://docs.github.com/en/rest/pulls/pulls |
| `GET /repos/{o}/{r}/pulls/{n}` | Pull requests: read (the stored copy was cut before this section's permission line; the neighbouring read calls on the page need Pull requests: read) | Response has `state`, `merged`, `mergeable`, `mergeable_state`, `head.sha`, `head.ref`, `base.ref`. Same page. |
| `GET /repos/{o}/{r}/pulls/{n}/files` | Pull requests: read | `per_page` max 100 (default 30), `page`. At most 3,000 files. Items have `filename`, `status` (the example shows `added`; other values are not listed in the copy read), `sha`. Same page. |
| `PATCH /repos/{o}/{r}/pulls/{n}` | Pull requests: write | Body `state`: `open` or `closed`. 200; 403; 422. Same page. |
| `GET /repos/{o}/{r}/pulls/{n}/merge` | Pull requests: read | 204 if merged, 404 if not. Same page. |
| `PUT /repos/{o}/{r}/pulls/{n}/merge` | **Contents: write** | Body `commit_title`, `commit_message`, `sha` ("SHA that pull request head must match to allow merge."), `merge_method` one of `merge`, `squash`, `rebase`. 200 with `sha`, `merged: true`, `message`; 403; 404; **405 when the merge can't be performed; 409 when `sha` was given and the head did not match**; 422. The page notes it does not support merge queues. Same page. |
| `GET /repos/{o}/{r}/commits/{ref}/statuses` | Commit statuses: read | `ref` a SHA or `heads/<branch>`. Newest first. Items have `state`, `context`, `target_url`, `description`. `GET .../commits/{ref}/status` gives the combined `state` and `statuses[]`; 404 possible. https://docs.github.com/en/rest/commits/statuses |
| `GET /repos/{o}/{r}` | Metadata: read (granted with every fine-grained token; not re-read for this build) | `full_name`, `default_branch`, `private`, `permissions`. Treat fields beyond `full_name` and `default_branch` as unconfirmed. |

**Rate limits** (https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api): 5,000 requests an hour for a personal access token. Secondary limits: at most 100 concurrent requests, 900 points a minute (GET 1 point, writes 5), **80 content-creating requests a minute and 500 an hour**. Limited responses are 403 or 429. Read `retry-after` (seconds) when present; if `x-ratelimit-remaining` is 0 wait until `x-ratelimit-reset` (UTC epoch seconds); otherwise wait at least one minute; back off and stop after a fixed number of retries. Continuing to send requests while limited can get the integration banned.

**Minimal token for this connector:** a fine-grained personal access token limited to the one site repository with **Contents: read and write**, **Pull requests: read and write**, **Commit statuses: read** (Metadata: read is added automatically).

## Netlify

- A pull request opened in a connected repository gets a Deploy Preview automatically. Its address is `https://deploy-preview-<pull request number>--<site name>.netlify.app` by default (docs give `deploy-preview-#--mysitename.netlify.app` and `https://deploy-preview-1234--my-site.netlify.app`). A site can instead use an automatic deploy subdomain on its own domain. https://docs.netlify.com/manage/domains/manage-domains/manage-domains-for-deploy-previews/ and https://docs.netlify.com/deploy/compare-preview-options/
- While the first deploy for a pull request is pending, that address returns Not Found; later pushes to the pull request update what it serves. https://docs.netlify.com/site-deploys/deploy-previews/
- Anyone with the address can open a Deploy Preview unless the site protects its deploys (password or team login). A protected preview can't be confirmed by fetching it. https://docs.netlify.com/deploy/compare-preview-options/
- Reporting to GitHub depends on the site's deploy notifications: "GitHub commit statuses" set a status on the commit which, for a successful deploy, includes a link to the Deploy Preview (default message "Deploy preview ready!"); "GitHub pull request comments" add a comment with the link and are on by default for new GitHub-connected sites; "GitHub commit checks" add detail to the Checks tab. https://docs.netlify.com/deploy/deploy-notifications
- Previews made by Netlify's own Agent Runners use a different address (`agent-<run id>--<site name>.netlify.app`); that is not this flow.
- **Observed on the owner's repository (read-only, 29 December 2026):** pull request #1 was opened by `netlify-coding[bot]` into `main` and merged; it has no pull request comments; commit statuses could not be read with the access available. So it is not known whether this site reports a status. The connector therefore uses a status's `target_url` when one points at a `.netlify.app` deploy preview for the head commit, and otherwise the default address pattern, and in both cases confirms the preview by fetching the page.
- Not confirmed: the exact `context` text of Netlify's commit status. Match on the target URL's host, not on the context string.
