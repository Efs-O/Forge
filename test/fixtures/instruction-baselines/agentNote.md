## Forge
Forge LLM runs local models in this machine's VS Code, and you can message its chats.
- To message Forge or another agent, load the `forge-agent-bus` skill first.
- Before you hand work to a Forge chat, or review its work, load `forge-local-agents`.
- **Multi-phase tasks run all nine pipeline stages — no ad-hoc step lists.** Work that spans more than one phase or file set means loading `forge-feature-pipeline` and working stages 1–9 in order, even when the phases are small fixes. Do not substitute a hand-written step list: size is not the trigger, phases are. Skipping a stage (e.g. stage 8 release) is only allowed when the owner says so, and you must name the skip. If the owner asked only for a plan, stop after the stage 2 verdict and report it; if they asked for the work to be built, fixed or shipped, a plan review that says AGREE starts the lanes. When the request is unclear, it is plan-only. The only consent gate is the push.
- For a consent round or a lane report on a board thread, load `forge-board`.
If those skills are not installed, ignore this section. It is yours to edit or delete.
