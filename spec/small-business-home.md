# Spec: one offer for small businesses

**Status:** Draft for the owner to look at. Not deployed.
**Date:** 2026-12-28
**Source:** owner chat, 2026-12-28: "I received some feedback on my website that the value proposition is unclear. I somewhat agree, i think we need to slim down and simplify the offering and the language". Of three directions, the owner chose "Small businesses".

This replaces `spec/services-page.md`, the three service cards (Launch, Build, Scale) and the hero copy in `spec/website-0.3.0.md`. The A/B test mechanism in that spec is unchanged.

## Rules

- The site speaks to one reader: a small business that needs a website or an app.
- Two offers only. Cloud and reliability work is background, not a service.
- Facts come from `/about` and `/projects`. No prices, guarantees, client names or quotes.
- Say each thing once, in plain words.

## Hero copy (experiment `hero-02`)

| Variant | Headline (`[ ]` marks the blue box) | Line below |
|---|---|---|
| A | I build websites and apps for [small businesses.] | One senior engineer designs it, launches it, and can keep it running. You get a fixed quote before work starts. |
| B | One engineer for your [website or app.] | I design it, launch it, and can keep it running for your small business. Fixed quote before work starts. |

The experiment id changed because both texts changed, so results do not mix with `hero-01`.

## Acceptance criteria

- **SB-AC-01** Each hero variant shows the copy above, and the page title and description name small businesses.
- **SB-AC-02** The offer is two cards, "A website" and "An app", each with one short description and a typical time, and no item list.
- **SB-AC-03** The home page, the About closing box and the contact page offer no enterprise, cloud or reliability service. The contact form asks for Website, App or Not sure.
- **SB-AC-04** `/services` is gone: no page, nav link, sitemap entry, build entry or deploy step.
- **SB-AC-05** "Who you'd work with" is one paragraph with the current title and a result already published on `/about`, and links there.
- **SB-AC-06** Home page order: hero, offer, how it works, things I've built, who you'd work with, closing box.

Tests: `e2e/homepage.spec.js`, `e2e/home-experience.spec.js`, `e2e/hero-experiment.spec.js`, `e2e/contact.spec.js`, `e2e/navigation.spec.js`.
