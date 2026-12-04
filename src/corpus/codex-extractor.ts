import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { CodexActivity, readCodexCorpus, resolveCodexCorpusPath } from './codex-reader.js';
import { NCA_ASK_RESULT_CLASSIFIER_VERSION } from './nca-ask-result-class.js';
import { resolveProjectSlug } from './slug.js';
import {
  CwdFilterMode, EventType, EXTRACTOR_VERSION, Manifest, OrientationEvent,
  RunOptions, RunReport, SCHEMA_VERSION, SubagentReport,
} from './types.js';
import { checkExistingVersion, resolveOutputPath, writeOutput } from './writer.js';

const SOURCE = 'codex_corpus' as const;
const DEFAULT_MIN_EVENTS = 5;

export interface CodexRunOptions extends RunOptions {
  inputPath?: string;
}

function isWindowsPath(value: string): boolean {
  return /^(?:[a-z]:[\\/]|\\\\)/i.test(value);
}

function windowsSpelling(value: string): string {
  const mountedDrive = /^\/mnt\/([a-z])(?:\/(.*))?$/i.exec(value);
  if (mountedDrive) return `${mountedDrive[1]}:/${mountedDrive[2] ?? ''}`;
  return value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');
}

function pathKey(value: string): string {
  const plain = windowsSpelling(value);
  return isWindowsPath(plain)
    ? path.win32.normalize(plain).replace(/\\+$/, '').toLowerCase()
    : path.posix.normalize(plain).replace(/\/+$/, '');
}

function hostPath(value: string): string {
  const plain = windowsSpelling(value);
  if (process.platform === 'win32') return plain;
  const drive = /^([a-z]):[\\/](.*)$/i.exec(plain);
  return drive
    ? `/mnt/${drive[1].toLowerCase()}/${drive[2].replace(/\\/g, '/')}`
    : value;
}

function gitCommonDir(worktree: string): string | null {
  try {
    const root = hostPath(worktree);
    const dotGit = path.join(root, '.git');
    if (fs.statSync(dotGit).isDirectory()) return pathKey(fs.realpathSync(dotGit));
    const match = /^gitdir: (.+)/.exec(fs.readFileSync(dotGit, 'utf8'));
    if (!match) return null;
    const gitDir = path.resolve(root, hostPath(match[1].trim()));
    const commonPointer = path.join(gitDir, 'commondir');
    const commonPath = fs.existsSync(commonPointer)
      ? path.resolve(gitDir, hostPath(fs.readFileSync(commonPointer, 'utf8').trim()))
      : gitDir;
    return pathKey(fs.realpathSync(commonPath));
  } catch {
    return null;
  }
}

function cwdFilter(projectRoot: string, includeWorktrees: boolean): (cwd: string | null) => boolean {
  const projectKey = pathKey(projectRoot);
  const projectGit = includeWorktrees ? gitCommonDir(projectRoot) : null;
  const worktrees = new Map<string, boolean>();
  return cwd => {
    if (!cwd) return false;
    const key = pathKey(cwd);
    if (key === projectKey) return true;
    if (!projectGit) return false;
    let belongs = worktrees.get(key);
    if (belongs === undefined) {
      belongs = gitCommonDir(cwd) === projectGit;
      worktrees.set(key, belongs);
    }
    return belongs;
  };
}

function rangeBound(input: string | undefined, flag: string): number | undefined {
  if (input === undefined) return undefined;
  const ms = Date.parse(input);
  if (!Number.isFinite(ms)) throw new Error(`Invalid ${flag} date: ${input}`);
  return ms;
}

function eventId(sessionId: string, project: string, eventType: EventType, key: string): string {
  return createHash('sha256')
    .update(JSON.stringify([SOURCE, project, sessionId, eventType, key]))
    .digest('hex').slice(0, 16);
}

function activityPath(activity: CodexActivity): string | null {
  if (activity.type !== 'tool' || !activity.file || !activity.cwd) return null;
  const cwd = activity.cwd;
  const platformPath = isWindowsPath(cwd) ? path.win32 : path.posix;
  return platformPath.isAbsolute(activity.file) || isWindowsPath(activity.file)
    ? activity.file
    : platformPath.join(cwd, activity.file);
}

export function extractCodex(options: CodexRunOptions): RunReport {
  const {
    projectName, projectRoot, phase, since, until, inputPath, corpusHome, metricsHome,
    dryRun = false, forceRewrite = false, minEventsThreshold = DEFAULT_MIN_EVENTS,
    includeWorktrees = false,
  } = options;
  const startedAt = new Date().toISOString();
  const sinceMs = rangeBound(since, '--since');
  const untilMs = rangeBound(until, '--until');
  if (sinceMs !== undefined && untilMs !== undefined && sinceMs > untilMs) {
    throw new Error('--since must be on or before --until');
  }
  const inRange = (timestamp: string) => {
    const ms = Date.parse(timestamp);
    return (sinceMs === undefined || ms >= sinceMs) && (untilMs === undefined || ms <= untilMs);
  };
  const inProject = cwdFilter(projectRoot, includeWorktrees);
  const corpusDir = inputPath ? path.resolve(inputPath) : resolveCodexCorpusPath(corpusHome);
  if (!fs.existsSync(corpusDir)) throw new Error(`Codex input does not exist: ${corpusDir}`);
  const slug = resolveProjectSlug(projectRoot);
  const cwdFilterMode: CwdFilterMode = includeWorktrees ? 'include-worktrees' : 'main-only';
  const expectedOutput = resolveOutputPath(projectName, metricsHome, SOURCE);

  if (!dryRun && !forceRewrite && !checkExistingVersion(expectedOutput, false, SOURCE).compatible) {
    throw new Error(`Incompatible Codex output version at ${expectedOutput}. Use --force-rewrite to overwrite.`);
  }

  const { sessions, untimedStreams, input } = readCodexCorpus(corpusDir);
  if (untimedStreams > 0 && sessions.length === 0) {
    throw new Error('Codex exec --json output has no timestamps or working directory. Supply the matching Codex rollout JSONL from the sessions directory.');
  }
  if (!sessions.some(session => session.activities.length > 0)) {
    throw new Error(
      `No recognizable Codex rollout activity in ${corpusDir} ` +
      `(${input.files_seen} files, ${input.unreadable_files} unreadable, ${input.malformed_lines} malformed lines).`,
    );
  }
  const exclusionReasons: Record<string, number> = Object.create(null);
  if (untimedStreams > 0) exclusionReasons.untimed_exec_stream = untimedStreams;
  const subagentReport: SubagentReport = {
    byFilenamePrefix: 0, byIsSidechain: 0, both: 0, conflicts: [], byCodexMetadata: 0,
  };
  const events: OrientationEvent[] = [];
  let sessionsIncluded = 0;
  let subagents = 0;

  for (const session of sessions) {
    const scoped = session.activities.filter(activity => inProject(activity.cwd));
    const selected = scoped.filter(activity => inRange(activity.timestamp))
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.order - b.order);
    const belongsToProject = scoped.length > 0 || inProject(session.cwd);
    if (belongsToProject && session.subagent) subagents++;
    const excluded = !belongsToProject ? 'wrong_cwd'
      : session.subagent ? 'subagent'
      : selected.length === 0 && scoped.length > 0 ? 'outside_time_range'
      : selected.length === 0 || selected.length < minEventsThreshold ? 'too_few_events'
      : undefined;
    if (excluded) {
      exclusionReasons[excluded] = (exclusionReasons[excluded] ?? 0) + 1;
      continue;
    }
    sessionsIncluded++;
    const first = selected[0];
    const base = {
      schema_version: SCHEMA_VERSION,
      extractor_version: EXTRACTOR_VERSION,
      source: SOURCE,
      source_session_id: session.id,
      source_project: projectName,
      nca_experiment_phase: phase,
      subagent: session.subagent,
      git_branch: session.branch,
    };
    const useMetaStart = session.startedAt !== null &&
      inProject(session.cwd) && inRange(session.startedAt) && session.startedAt <= first.timestamp;
    events.push({
      ...base,
      event_id: eventId(session.id, projectName, 'session_start', ''),
      event_type: 'session_start',
      timestamp: useMetaStart ? session.startedAt! : first.timestamp,
      source_cwd: useMetaStart ? session.cwd : first.cwd,
    });

    for (const activity of selected) {
      const event = { ...base, timestamp: activity.timestamp, source_cwd: activity.cwd };
      if (activity.type === 'prompt') {
        events.push({
          ...event,
          event_id: eventId(session.id, projectName, 'user_prompt_submit', activity.id),
          event_type: 'user_prompt_submit',
          prompt_hash: activity.hash,
          prompt_length: activity.length,
        });
      } else {
        events.push({
          ...event,
          event_id: eventId(session.id, projectName, 'post_tool_use', activity.id),
          event_type: 'post_tool_use',
          tool_name: activity.name,
          tool_status: activity.status,
          tool_kind: activity.kind,
          file_path: activityPath(activity),
          ...(activity.resultClass ? {
            result_class: activity.resultClass,
            result_classifier: NCA_ASK_RESULT_CLASSIFIER_VERSION,
          } : {}),
        });
      }
    }
  }

  // Preserve the rollout's order where multiple items share a timestamp.
  events.sort((a, b) => a.timestamp.localeCompare(b.timestamp)
    || a.source_session_id.localeCompare(b.source_session_id));
  const eventCounts: Record<EventType, number> = { session_start: 0, user_prompt_submit: 0, post_tool_use: 0 };
  const cwdEventCounts: Record<string, number> = Object.create(null);
  for (const event of events) {
    eventCounts[event.event_type]++;
    const cwd = event.source_cwd ?? '(no-cwd)';
    cwdEventCounts[cwd] = (cwdEventCounts[cwd] ?? 0) + 1;
  }
  const temporalRange = { earliest: events[0]?.timestamp ?? null, latest: events[events.length - 1]?.timestamp ?? null };
  const sessionsTotal = sessions.length + untimedStreams;
  const sessionsExcluded = sessionsTotal - sessionsIncluded;
  subagentReport.byCodexMetadata = subagents;
  const damagedInput = input.unreadable_files + input.unrecognized_files + input.malformed_lines > 0;
  if (!dryRun && events.length === 0 && damagedInput &&
      fs.existsSync(expectedOutput) && fs.statSync(expectedOutput).size > 0) {
    throw new Error(
      'Codex selected no events and the input contains unreadable, unrecognized, or malformed records. ' +
      'The existing Codex metrics were preserved.',
    );
  }
  let outputPath: string | undefined;
  let manifestPath: string | undefined;

  if (!dryRun) {
    const manifest: Manifest = {
      schema_version: SCHEMA_VERSION,
      extractor_version: EXTRACTOR_VERSION,
      source: SOURCE,
      project: projectName,
      project_root: projectRoot,
      corpus_slug: slug,
      phase,
      since: since ?? null,
      until: until ?? null,
      sessions_seen: sessionsTotal,
      sessions_included: sessionsIncluded,
      sessions_excluded: sessionsExcluded,
      exclusion_reasons: exclusionReasons,
      event_counts: eventCounts,
      temporal_range: temporalRange,
      subagent_report: subagentReport,
      cwd_filter_mode: cwdFilterMode,
      cwd_event_counts: cwdEventCounts,
      codex_input: input,
      output_path: expectedOutput,
      output_sha256: null,
      generated_at: startedAt,
      started_at: startedAt,
      completed_at: new Date().toISOString(),
    };
    ({ outputPath, manifestPath } = writeOutput(events, manifest, projectName, metricsHome, SOURCE));
  }

  return {
    slug, corpusDir, sessionsTotal, sessionsIncluded, sessionsExcluded, exclusionReasons,
    eventCounts, totalEvents: events.length, temporalRange, subagentReport, cwdFilterMode,
    cwdEventCounts, codexInput: input, outputPath, manifestPath,
  };
}
