---
title: Licensing and Pro
description: Compare Free, Monthly, Pro, Team, Trial, and Education tiers, activate offline-verified tokens, and understand FSL-1.1-MIT.
order: 7
section: guide
keywords: [pricing, license, pro, free, monthly, team, trial, education, polar, ed25519, offline token, fsl, mit, refund]
---

Lingua is free to download and use with no account or license key required. Paid plans unlock unlimited tabs, Go and Rust execution, notebooks, bring-your-own-key AI, and full run history.

## Plan comparison

| Capability | Free | Monthly ($5/mo) | Pro (one-time) | Team ($7/seat/mo) |
| --- | --- | --- | --- | --- |
| Open tabs at a time | 3 | Unlimited | Unlimited | Unlimited |
| Saved snippets | 5 | Unlimited | Unlimited | Unlimited |
| Saved DB connections (Desktop) | 3 (Local unlimited) | Unlimited | Unlimited | Unlimited |
| Languages | JS, TS, Python, Ruby | All 6 (+ Go & Rust) | All 6 (+ Go & Rust) | All 6 (+ Go & Rust) |
| SQL & HTTP workspaces, 31 utilities | Included | Included | Included | Included |
| Utility pipelines | First 3 steps | Unlimited + saved | Unlimited + saved | Unlimited + saved |
| Execution Timeline | Last 20 steps | Up to 5,000 steps | Up to 5,000 steps | Up to 5,000 steps |
| Notebooks, BYOK AI, full history | — | Included | Included | Included |
| Billing & updates | Free forever | Cancel anytime | Perpetual + 12 mo updates | Subscription (not perpetual) · 1 shared key (3 devices/seat) + invoicing |

> **Current Pro pricing:** See [Pricing](/pricing) for the live Pro price (including Early Adopter offers) and direct checkout via Polar. Pro is a perpetual license — after 12 months of included updates, your existing version and Pro entitlement never expire.

## Free 14-day trial and Education

- **14-day Pro trial:** No credit card required. Open **Settings → Account → License → Try Lingua Pro free for 14 days**, enter your email, and click **Start free trial**. Starting the trial needs an internet connection once; after activation, the trial token works offline. One trial per email and device.
- **Education (free Pro for 1 year, renewable):** Students and teachers with an eligible academic domain (`.edu`, `.ac.uk`, `.edu.mx`, `.edu.au`, `.edu.ca`, `.edu.br`, `.ac.in`) can claim a renewable one-year Pro license under **Settings → Account → License → Educational license**.

## How offline license verification works

Every paid plan issues an **Ed25519-signed license token** verified locally against a public key embedded in the app:

- Startup never blocks waiting on a license server.
- To activate manually, open **Settings → Account → License → Paste a license token** and click **Apply**.
- Pro tokens cover up to **3 devices**. When moving to a new machine, deactivate an old slot under **Settings → Account → License** to free it immediately.
- Team subscriptions issue **one shared team key** to the purchasing email covering **3 devices per paid seat** (up to 1,000 total) while subscribed (not perpetual). Any holder of the shared key can deactivate a device slot under **Settings → Account → License**; to replace a key when a member leaves, email `hello@linguacode.dev`.
- Paid checkout, receipts, and refunds are handled through **Polar**. Refunds are available within 14 days of purchase (a full refund deactivates the issued license).

## Source-available license (FSL-1.1-MIT)

Lingua's source code on [GitHub](https://github.com/johnny4young/lingua) is published under **FSL-1.1-MIT** (Functional Source License, Version 1.1, MIT Future License):

- You may read, run, modify, and redistribute the code for personal, educational, internal business, or evaluation purposes.
- Competing commercial products or services that substitute for Lingua are prohibited during the two-year Fair Source window.
- Two years after each release, that release automatically converts to **MIT**.

Read the full legal terms on the [Licensing page](/licensing) or email `hello@linguacode.dev` for education or team inquiries.
