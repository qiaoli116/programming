# Devlog

Design records for pizza-shop: six Claude Code agents running a pizza shop. Each file covers one feature, design or decision.

## Layout

```
devlog/
  README.md          this file, with the index
  _TEMPLATE.md       copy into an iteration folder
  iteration-1/
    yyyymmdd-nn-name.md
    assets/          images used by this iteration's devlogs
```

The plan and the page design live in [docs/](../docs/): [workflow.html](../docs/workflow.html) and [simulation.html](../docs/simulation.html).

## Process

A devlog goes `Draft` → `Design` → `Spec` → `In Progress` → `Done` (with a date and an **Outcome**), or `Superseded` (with a link). Each decision is marked **Agreed**, with where it was decided, or **Proposed**, meaning this devlog's suggestion. Keep devlogs generic: no real people, companies, secrets or links.

## Naming

`yyyymmdd-nn-short-kebab-name.md`: the date, a 2-digit number within the day starting at `01`, and a name under 30 characters.

## Index

### Iteration 1

| Devlog | Status | About |
|---|---|---|
| [iteration-1/20261201-01-agent-shop-build.md](iteration-1/20261201-01-agent-shop-build.md) | Done | The working shop: six long-lived Claude Code sessions (Order Desk, two kitchens, Manager, two drivers) on the subscription. A plain-code Orchestrator with the Order Board as a job queue. The simulation page driven by real events. Demo slips for the Manager to catch (disclosed). 31 logic tests, a browser smoke test and a live check. |
