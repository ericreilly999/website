# Spec: one offer for small businesses

**Status:** Live. In production since v0.4.0 (2027-01-01); the audience line changed in v0.4.1 (2027-01-01).
**Date:** 2026-12-28
**Source:** owner chat, 2026-12-28: "I received some feedback on my website that the value proposition is unclear. I somewhat agree, i think we need to slim down and simplify the offering and the language". Of three directions, the owner chose "Small businesses", then set the framing: "I'm a technical guy with strong tech expertise that can handle all things technical for your business". The owner agreed to the scope, the project-then-support model and the ideal client below, and left availability open to agreement with each client.

This replaces `spec/services-page.md`, the three service cards (Launch, Build, Scale) and the hero copy in `spec/website-0.3.0.md`. The A/B test mechanism in that spec is unchanged.

## Rules

- The site speaks to one reader: a small to medium business with limited technical staff or knowledge, in any industry (owner, 2027-01-01).
- One promise: the tech department for that business. The hero does not mention remote work; the line above the cards and the contact page say engagements are remote-first, with onsite work in Tampa as needed. It covers websites, apps, automations and integrations, hosting and cloud. It does not cover hardware or everyday IT (laptops, printers, Wi-Fi, email problems), and the page says so.
- The home and contact pages say "we" under the owner's own name, not a business name. About and Projects stay in his own voice.
- Only what is true today: the owner leads every project and brings people in when needed. No "our team", no headcount.
- Work starts with one fixed-quote project. Ongoing support is optional.
- No promise about hours, response times or emergencies. The schedule is agreed with the quote.
- Facts come from `/about` and `/projects`, or from the owner directly (`.project/decisions.md`). No prices, guarantees, client names or quotes.
- Say each thing once, in plain words.

## Hero copy (experiment `hero-02`)

| Variant | Headline (`[ ]` marks the blue box) | Line below |
|---|---|---|
| A | The tech department for your [small business.] | Websites, apps, and the systems behind them. We build it, fix it, and keep it running, so you don't have to. |
| B | We run the tech. [You run the business.] | Your small business gets a tech department: websites, apps, and automations, built and kept running. |

The experiment id changed because both texts changed, so results do not mix with `hero-01`.

## Acceptance criteria

- **SB-AC-01** Each hero variant shows the copy above, and the page title and description name small businesses.
- **SB-AC-02** The offer is four cards (Websites, Apps, Automations, Hosting and cloud), each with one short description and no item list. Websites and Apps give a typical time. A line above says who it is for, and a line below says what is not covered.
- **SB-AC-03** The home page, the About closing box and the contact page offer no enterprise or reliability consulting. The contact form asks for Website, App, Automation, Hosting or cloud, or Not sure.
- **SB-AC-04** `/services` is gone: no page, nav link, sitemap entry, build entry or deploy step.
- **SB-AC-05** "Who leads the work" is one paragraph that names the owner as lead, followed by the owner's own two sentences: role, years, background and a general track record, and links to `/about`. Specific results, such as fewer incidents, appear on `/about` only.
- **SB-AC-06** Home page order: hero, offer, how it works, recent work, who leads the work, closing box.
- **SB-AC-07** The headshot shows on the home and About pages with the alt text "Eric Reilly".
- **SB-AC-08** The home and contact pages never say "I" or "me" (the message after a contact form is sent included), claim no team or headcount, and say outside the hero that work is remote-first, with onsite work in Tampa as needed.

Tests: `e2e/homepage.spec.js`, `e2e/home-experience.spec.js`, `e2e/hero-experiment.spec.js`, `e2e/contact.spec.js`, `e2e/navigation.spec.js`.
