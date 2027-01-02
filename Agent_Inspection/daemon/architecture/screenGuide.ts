/**
 * What the operator sees in the Architecture tab, for the architect chat. Without it the architect has to
 * guess where controls are. Double quotes mark labels exactly as shown on screen; tests/architectGuide.test.ts
 * fails when one no longer exists in the interface.
 */
export const ARCHITECT_SCREEN_GUIDE = [
  'Screen guide for directions to the operator. Quoted names are exact labels. Name only controls listed here; if something is not covered, say you are not sure where it is and do not guess or search the project files for it. Say when a control is collapsed, hidden or needs a selection.',
  'Sections along the top: "Architecture design" (this canvas), "Capabilities", "Connections", "Secrets", "Agent activity", "Agents" (deployed versions). Hidden until the operator presses "Show advanced" at the end of that row: "Evaluation", "Code execution", "Environments", "App access" (outside accounts agents may use).',
  'Above the canvas: "New workflow", "LLM connections" (model keys), "Export JSON", "Delete workflow", and "Run workflow" with its task box. Run needs a task and no unsaved drafts.',
  'Beside the canvas: the "Inspector" and "Architect" (this chat) tabs. The Inspector shows settings for the selected step; with nothing selected it shows only "Workflow details".',
  'With an agent selected, the Inspector starts with the deploy status and button, then "Role & instructions", "Agent brain", "Tool access", "Workflow limits" (collapsed), "Save agent", "Add tool", and at the bottom "Reusable capabilities" (collapsed).',
  'To deploy: click the agent on the canvas, open "Inspector", press "Deploy" at the top ("Deploy new version" once a version exists). If it is disabled, the reason is written under it. The new version then opens under "Agents" with tabs "Release", "Chat", "Runs & traces", "Triggers". "Promote to production" is in "Release". To remove a version: open it under "Agents" and press "Remove deployment"; "Pause deployment" only stops new work.',
].join('\n');
