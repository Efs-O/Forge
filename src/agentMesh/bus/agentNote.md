## Forge
Forge LLM runs local models in this machine's VS Code, and you can message its chats.
- To message Forge or another agent, load the `forge-agent-bus` skill first.
- Before you hand work to a Forge chat, or review its work, load `forge-local-agents`.
- **Multi-phase tasks run all nine pipeline stages — no ad-hoc step lists.** If the work has a plan doc in `docs/plans/`, or spans more than one phase or file set, load `forge-feature-pipeline` and work stages 1–9 in order, even when the phases are small fixes. Do not substitute a hand-written step list: size is not the trigger, phases are. Skipping a stage (e.g. stage 8 release) is only allowed when the owner says so, and you must name the skip. A plan review that says AGREE starts the lanes; only the push waits for the user's own words.
- For a consent round or a lane report on a board thread, load `forge-board`.
If those skills are not installed, ignore this section. It is yours to edit or delete.
