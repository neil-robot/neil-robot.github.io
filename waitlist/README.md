# Educators' waitlist

The form on the landing page sends each sign-up to a Google Apps Script web app ([Code.gs](Code.gs)), which stores it in a Google Sheet. That sheet is also the CRM. No other service is involved, and the data stays in one Google account.

## What it does

- Stores each sign-up as a row of the `Waitlist` sheet. The form has two steps. The email and the consent put the person on the list. The questions that follow are optional, and fill in the rest of their row. Signing up again with the same email keeps the one row.
- Sends a short welcome email with an unsubscribe link, at most 50 a day.
- The unsubscribe link opens the site's unsubscribe page (`site/unsubscribe.html`), which has a button. Mail scanners open links on their own, so nothing happens without the click. The page sends the request itself, because Google's own web app pages fail for people who are signed in to more than one Google account.
- `sendUpdate` sends the monthly update, written in the `Updates` sheet, to everyone still subscribed.
- Against spam: a hidden field that only bots fill in, a refusal of forms sent within 2 seconds of loading the page, and at most 60 sign-ups an hour. The answers to the questions reach a row only with a key that the first step returns, which lasts 6 hours, and they fill only empty cells, so signing up with someone else's email can't change what that person said.

## Set it up

It takes about 15 minutes.

1. **Choose the Google account.** The emails go out from its address, so a project account (a new Gmail for Neil, or a Google Workspace account on the domain from F4) keeps your personal address private.
2. In that account, create a Google Sheet named "Neil waitlist".
3. Open **Extensions → Apps Script**. Replace the sample code with [Code.gs](Code.gs). In `SETTINGS`, set `replyTo` to the contact address on the site, unless that is this account's own address, and `signature`. Save.
   If the editor says "Sorry, unable to open the file at this time", the browser is signed in to more than one Google account. Use a private window signed in to the project account alone. Or, in the sheet, record a macro (**Extensions → Macros → Record macro**, then **Save**), which creates the script project; open it from [script.google.com](https://script.google.com), switched to the project account; replace the macro's code with Code.gs, and delete the macro from `appsscript.json` (**Project Settings → Show "appsscript.json" manifest file in editor**).
4. Pick `setup` in the function list and click **Run**. Approve the permissions: the script needs this spreadsheet, and sending email as you. Google warns that it hasn't verified the app: it is your own script, so click **Advanced → Go to Neil waitlist (unsafe)**, choose the project account, and allow. Two sheets appear: `Waitlist` and `Updates`.
5. **Deploy → New deployment**, type **Web app**. Execute as: **Me**. Who has access: **Anyone**. Click Deploy and copy the web app URL, which ends in `/exec`.
6. In the site, set `waitlistEndpoint` in `site/assets/js/config.js` to that URL, and the contact address as its two halves, `contactUser` and `contactDomain` (the site's [README](../README.md), "Before the launch", says why).
7. **Test it.** Run `testWelcome` to get the welcome email. It goes to the address in the script property `testEmail` (**Project Settings → Script properties**), or else to the project account itself. Gmail picks the tab, Primary or Promotions, for each recipient, and learns from what that person does: after you move an email from the project account to Primary, its later emails tend to land there too. To see the tab a new subscriber sees, send it to a Gmail inbox that has never had mail from the project account. Then serve the site (`python3 -m http.server -d site 8000`), sign up with your own address at http://localhost:8000, and check three things: the new row, the welcome email, and its unsubscribe link. Before the launch, the link's page isn't live yet, so open it on your server instead: `http://localhost:8000/unsubscribe.html`, then the `#` and the token from the link. Then delete the test row.

"Anyone" lets people sign up without logging in. The script runs as you, but a visitor can only reach what it offers: storing a sign-up, and unsubscribing with a token from an email. `setup`, `sendUpdate` and `testWelcome` refuse to run for anyone but the sheet's owner, in the editor.

To work on the list from your own Google account, share the sheet with it as an editor. Run the script's functions from the project account only: in the editor they run as whoever is signed in, and would email from that person's address, so for anyone else they refuse.

After you change Code.gs, deploy a new version for the change to go live: **Deploy → Manage deployments → Edit → Version: New version → Deploy**. The URL stays the same.

## The sheet as the CRM

| Column | Filled by | What |
|---|---|---|
| `created_at`, `email` | the form's first step | Who joined, and when |
| `name`, `institution`, `role`, `students`, `spike_kits`, `also_has`, `teach`, `call_ok` | the form's second step | The answers, all optional. Empty for people who skipped the questions |
| `consent`, `consent_text`, `page` | the form | The record of consent: what the person agreed to, where. Don't edit |
| `status` | you | new, contacted, call booked, interviewed, pilot, customer, not a fit, unsubscribed |
| `notes`, `last_contact` | you | Anything you learn. The script updates `last_contact` when it emails |
| `welcome_sent_at`, `last_update`, `unsubscribed_at`, `token` | the script | Don't edit |

People with `call_ok` = yes are the first candidates for the customer interviews (R2). Sort by `students` and `spike_kits` to find the institutions that fit the course best. The welcome email asks the people who skipped the questions to reply with what they teach; note their answers in `notes`.

A sheet made before the form had two steps also has a `country` column. The form no longer asks for it, so it stays empty for new sign-ups; delete it if you like.

## Send the monthly update

1. Add a row to `Updates`: an `id` such as `2027-02`, a `subject`, and a `body` in plain text. `{name}` in the body becomes each person's name, or "there" for people who didn't give one, so start the body with "Hi {name},". [emails.md](emails.md) has a first draft.
2. Run `sendUpdate`. It skips people who unsubscribed and people who already have this update. Each email ends with a line saying why the person gets it, and the unsubscribe link.
3. A consumer Google account can send about 100 emails a day from a script, and a Google Workspace account about 1,500. If the list is longer, run `sendUpdate` again the next day: it continues where it stopped. Past a few hundred people, move the list to an email service.

## Before the first email

- The consent box on the form is required and unticked. The sheet keeps its wording and the time of sign-up.
- Every email has the unsubscribe link and says why the person gets it: the welcome thanks them for signing up, and each update ends with a line saying so.
- Check each email against the private plan's list of what can't be public yet. `scripts/check_site.py` checks the site, not the emails.
- Check the rules for marketing email where your recipients live. Israel's anti-spam law (section 30A of the Communications Law) sets requirements for advertising messages, including how they are labeled. The US CAN-SPAM Act asks for a postal address in commercial email. The GDPR applies to people in the EU.
- Keep the data only as long as the privacy notice says.
