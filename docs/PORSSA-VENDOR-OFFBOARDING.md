# Porssa USA: vendor offboarding checklist

**Who does this:** you (the owner). The machine must not touch porssausa.com until every box in sections 1 to 8 is ticked.
**Time needed:** about 60 to 90 minutes.
**Why it matters:** two parties editing one site makes results impossible to attribute, and a leftover vendor login is a security hole.

Work top to bottom. **The order matters**: you add your own access before removing theirs, so you never lock yourself out.

What we already know about the site (from its public pages on 15 Dec 2026): WordPress, built with **Elementor 4.4.3**, a caching/optimisation plugin (a `wp-speed` cache folder), and **Google Tag Manager**. The SEO plugin could not be identified from outside.

---

## 1. Before you remove anything

- [ ] **Tell the vendor in writing** (email) that their work on porssausa.com ends today, and that you are revoking access. Keep it short and factual.
- [ ] **Ask them for a handover list** in the same email:
  - every page, post and redirect they created or edited, with dates
  - every plugin they installed
  - every account or tool they connected (Google, Bing, rank trackers, SEO tools)
  - every backlink they built or bought for this site
  - Don't wait for the reply before continuing. Their answer goes into the baseline when it arrives.
- [ ] **Take a full backup** of the site (your hosting panel's backup tool, or UpdraftPlus). Write down the date and time: ________________

## 2. Record what the vendor did (for the baseline)

Results from their work must not be credited to the machine, so record it now.

- [ ] **Their two quartzite collection pages.** Write the URLs:
  - 1. ______________________________________ published on ________
  - 2. ______________________________________ published on ________
- [ ] **Their sitewide metadata change.** Write the date it went live: ________. Then capture the current titles and meta descriptions:
  - easiest: in your SEO plugin, export them, or
  - save the HTML of the homepage and 5 important pages (browser: File, Save Page As, "Webpage, HTML only"). These can be loaded into the machine as page snapshots.
- [ ] **Their links.** If they send a backlink list, save it. If not, note "no list provided". (We will review the link profile in Phase 5. Nothing gets disavowed automatically.)

## 3. Google Search Console (do this before section 6)

- [ ] Open Search Console, select the porssausa.com property, then **Settings, Users and permissions**.
- [ ] **Make sure YOU are listed as Owner** with your own Google account, and that your ownership is verified (Settings, Ownership verification). **If you are not a verified owner, verify yourself first** (DNS record or HTML file). Removing the vendor while they hold the only verification can lock you out.
- [ ] Remove every user that belongs to the vendor, including any "Delegated owner".
- [ ] Under Ownership verification, note any verification method you don't recognise (for example their HTML file or DNS record). Remove it only after your own verification is confirmed.
- [ ] Write the property type you have: Domain property (`sc-domain:porssausa.com`) or URL-prefix property: ________

## 4. Google Analytics 4

- [ ] GA4: **Admin, Account access management**: remove vendor users.
- [ ] **Admin, Property access management**: remove vendor users.
- [ ] Note the **GA4 property ID** (Admin, Property details): ________________
- [ ] Note which **key events** exist (Admin, Events, marked as key events), for example a form submit or click-to-call: ________________

## 5. Google Tag Manager (the site uses it)

- [ ] GTM: **Admin, User Management** (both account and container level): remove vendor users.
- [ ] Open **Versions**. Note any version published by the vendor and what it changed. Don't roll anything back yet; just record it.

## 6. The `seo@` Google account they used

- [ ] Find out who owns it. If it is a Porssa Google Workspace account, the Porssa admin controls it.
- [ ] **Change its password.**
- [ ] **Security, Recovery email and phone**: remove any that belong to the vendor; add your own or Porssa's.
- [ ] **Security, Your devices**: sign out every device.
- [ ] **Security, Third-party apps with account access**: remove anything you don't recognise (SEO tools, rank trackers, reporting tools).
- [ ] **Security, App passwords**: delete all.
- [ ] Gmail **Settings, Forwarding and POP/IMAP** and **Filters**: remove any forwarding to outside addresses.
- [ ] Turn on 2-Step Verification on a device you control.

## 7. WordPress

Log in to porssausa.com/wp-admin with an Administrator account that is yours (not shared).

**Users**
- [ ] **Users, All Users**: list every Administrator, Editor and Shop Manager. For each vendor account: **Delete**, and when WordPress asks, **attribute all content to** a Porssa admin user (so their pages are kept, not deleted).
- [ ] If the vendor used a shared login (one Porssa account everyone knows): **change its password**, and in that user's profile press **Log Out Everywhere Else**.
- [ ] In every remaining admin's profile, scroll to **Application Passwords** and revoke any you don't recognise.

**Plugins** (Plugins, Installed Plugins)
- [ ] Look for **remote-management connectors** and remove or disconnect them if the vendor set them up: ManageWP Worker, MainWP Child, InfiniteWP Client, WP Remote, BlogVault, Jetpack connected to a WordPress.com account that isn't yours.
- [ ] Look for **file managers** or **database tools** (WP File Manager, Adminer, WP phpMyAdmin): deactivate and delete unless you use them.
- [ ] Look for **SMTP/mail plugins** configured with the vendor's email credentials: switch to Porssa's own.
- [ ] **Do NOT delete the SEO plugin** (Yoast, Rank Math or similar), even if the vendor installed it. It holds the titles and meta descriptions. Write its name: ________________
- [ ] Write down any other plugin you don't recognise: ________________

**Scheduled tasks**
- [ ] **Posts** and **Pages**: filter by **Scheduled**. Cancel anything the vendor queued.
- [ ] Install the free **WP Crontrol** plugin, open **Tools, Cron Events**, and look for events from plugins you just removed or don't recognise. Note them; delete only if you are sure. (You can remove WP Crontrol afterwards.)

**Redirects**
- [ ] If a redirect plugin exists (Redirection, Rank Math redirects, Yoast Premium redirects), export or screenshot the redirect list.

## 8. Hosting and other access

- [ ] **Hosting panel** (cPanel, hPanel, etc.): remove any user, FTP/SFTP account or SSH key the vendor had; change passwords they knew.
- [ ] **Database**: if the vendor ever had database credentials, change the database password (and update `wp-config.php`; ask your host if unsure).
- [ ] **Domain registrar and DNS / Cloudflare**: remove vendor access if they had any.
- [ ] **Bing Webmaster Tools**: remove vendor users.
- [ ] **Google Business Profile**: remove the vendor from managers if they were added.

## 9. Confirm

- [ ] Every box above is ticked.
- [ ] Date completed: ________________
- [ ] **Reply in the build chat with:** "Porssa offboarding done", the two vendor page URLs, the metadata-change date, the SEO plugin name, the GSC property type, and the GA4 property ID.

---

### The same vendor also works on Consult Pros

The build runs Consult Pros in parallel with Porssa, and the same vendor has been doing its SEO. **Before the machine touches consultprosinc.com, run this same checklist there too** (Consult Pros has no Search Console yet, so section 3 becomes "create the property and verify it yourself").
