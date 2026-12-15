# TPW status refresh

Refreshes TPWODL application statuses in a Google Sheet three times a day, without anyone's computer being on.

- Opens the public TPWODL "View Status" page in headless Chrome and lets the page get its own short-lived guest token, the same way a visitor's browser does.
- Looks up every application that is not yet `SERVICE RELEASED` and writes changed status, release date and change date back to the sheet through a Google Apps Script web app.
- Tells the web app when it has finished, so the next sheet in the chain can refresh right after.

Runs on GitHub Actions: `.github/workflows/tpw-refresh.yml`. Use **Actions > TPW status refresh > Run workflow** for a manual run.

Needs two repository secrets (**Settings > Secrets and variables > Actions**):

| Secret | What it is |
|---|---|
| `WEBAPP_URL` | The sheet's Apps Script web app link |
| `TPW_SECRET` | The shared word the web app checks |

No passwords, links or reference numbers are stored in this repository or printed in its logs.
