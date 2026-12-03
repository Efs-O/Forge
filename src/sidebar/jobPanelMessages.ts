import type { JobPanelMeta } from '../jobs/jobPanelSnapshot';

/** Wire shapes for the sessions panel's Jobs section, re-exported by the message bridge.
 * Scope snapshots and acknowledgements to `panelId` so replaced panels discard stale messages.
 */
export type { JobPanelMeta };

/** The panel opened; the host starts pushing and subscribes to store changes. */
export interface JobsPanelOpenedMsg {
  type: 'jobsPanelOpened';
  panelId: number;
}
/** The panel closed; the host stops pushing and releases every listener. */
export interface JobsPanelClosedMsg {
  type: 'jobsPanelClosed';
  panelId: number;
}
/** A job row was clicked; the host navigates and answers with `jobOpened`. */
export interface OpenJobMsg {
  type: 'openJob';
  panelId: number;
  id: string;
}
/** The whole jobs list, as the store read it for this panel generation. */
export interface JobsSnapshotMsg {
  type: 'jobsSnapshot';
  panelId: number;
  jobs: JobPanelMeta[];
}
/** Navigation for `id` succeeded; the webview may collapse the panel. */
export interface JobOpenedMsg {
  type: 'jobOpened';
  panelId: number;
  id: string;
}
