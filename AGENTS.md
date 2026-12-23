# Sadā Studio: guide for agents and contributors

## Final decision: the Studio composes the picture, the orchestrator never does

Scenes, the mosque's template, transitions, logo, QR code, banner, recited verse, microphone mute: everything is composed
**once, here**, then published to the server and sent straight to the mosque's screens over the local network. The back
office keeps the state; the orchestrator follows the schedule, relays and records.

- Never move composition back to the server, not even for one element. It was undone several times already.
- A new visual element goes in `src/core/program/` and `src/core/sources/compositor.ts`; the server only carries its state.
- Comments or code that still speak of a programme composed by the orchestrator are leftovers to remove.
- If a task seems to need composition on the server, stop and ask the maintainer.

Reasons and history: [decision 0001](https://github.com/thesadaproject/sada/blob/main/docs/decisions/0001-the-studio-composes.md)
in the `sada` repository.

## Checks

`npm run lint`, `npm run typecheck`, `npm test`, and `npm run build` for the full bundle. Conventional commits in English;
release-please writes versions and the changelog.
