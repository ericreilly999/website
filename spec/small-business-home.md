# Spec: one offer for small businesses

**Status:** Draft for the owner to look at. Not deployed.
**Date:** 2026-12-28
**Source:** owner chat, 2026-12-28: "I received some feedback on my website that the value proposition is unclear. I somewhat agree, i think we need to slim down and simplify the offering and the language". Of three directions, the owner chose "Small businesses", then set the framing: "I'm a technical guy with strong tech expertise that can handle all things technical for your business". The owner agreed to the scope, the project-then-support model and the ideal client below, and left availability open to agreement with each client.

This replaces `spec/services-page.md`, the three service cards (Launch, Build, Scale) and the hero copy in `spec/website-0.3.0.md`. The A/B test mechanism in that spec is unchanged.

## Rules

- The site speaks to one reader: an owner-run business with no technical staff, in Tampa or remote, in any industry.
- One promise: the tech person for that business. It covers websites, apps, automations and integrations, hosting and cloud. It does not cover everyday IT (laptops, printers, Wi-Fi, email problems), and the page says so.
- Work starts with one fixed-quote project. Ongoing support is optional.
- No promise about hours, response times or emergencies. The schedule is agreed with the quote.
- Facts come from `/about` and `/projects`. No prices, guarantees, client names or quotes.
- Say each thing once, in plain words.

## Hero copy (experiment `hero-02`)

| Variant | Headline (`[ ]` marks the blue box) | Line below |
|---|---|---|
| A | The tech person for your [small business.] | Websites, apps, and the systems behind them. I build it, fix it, and keep it running, so you don't have to. |
| B | I handle the tech. [You run the business.] | Websites, apps, and automations for small businesses, built and kept running by one senior engineer. |

The experiment id changed because both texts changed, so results do not mix with `hero-01`.

## Acceptance criteria

- **SB-AC-01** Each hero variant shows the copy above, and the page title and description name small businesses.
- **SB-AC-02** The offer is four cards (Websites, Apps, Automations, Hosting and cloud), each with one short description and no item list. Websites and Apps give a typical time. A line above says who it is for, and a line below says what is not covered.
- **SB-AC-03** The home page, the About closing box and the contact page offer no enterprise or reliability consulting. The contact form asks for Website, App, Automation, Hosting or cloud, or Not sure.
- **SB-AC-04** `/services` is gone: no page, nav link, sitemap entry, build entry or deploy step.
- **SB-AC-05** "Who you'd work with" is one paragraph with the current title and a result already published on `/about`, and links there.
- **SB-AC-06** Home page order: hero, offer, how it works, things I've built, who you'd work with, closing box.

Tests: `e2e/homepage.spec.js`, `e2e/home-experience.spec.js`, `e2e/hero-experiment.spec.js`, `e2e/contact.spec.js`, `e2e/navigation.spec.js`.
