export interface Selection {
  projectId?: string;
  viewId?: string;
  revision?: string | number;
  componentId?: string;
  findingId?: string;
  analysisId?: string;
  label?: string;
  metric?: string;
  filters?: unknown;
  inputs?: unknown;
}

export type Investigation = 'reconciliation' | 'comparison' | 'details' | 'stores';

export interface AssistantOptions {
  directory: string;
  authorizeWorkspace(path: string): Promise<string>;
  analyze(input: {
    workspacePath: string;
    projectId?: string;
    revision?: number;
    selection?: Selection;
    question: string;
    kind: Investigation;
    signal: AbortSignal;
  }): Promise<{ text: string; data: unknown }>;
  callTool?(workspacePath: string, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
}

export interface SessionInfo {
  id: string;
  title: string;
  updated: number;
}

export interface ModelOption {
  id: string;
  name: string;
  images: boolean;
}

export interface AssistantResult {
  projectId?: string;
  kind: string;
  data: unknown;
}

export interface ChatMessage {
  id: number;
  role: 'user' | 'assistant' | 'tool' | 'summary';
  text: string;
  attachments?: string[];
  selection?: Selection;
  name?: string;
  failed?: boolean;
  result?: AssistantResult;
  arguments?: unknown;
  modelCallId?: string;
}

export type ContextItemKind = 'system' | 'toolDefinition' | 'user' | 'selection' | 'attachment' | 'assistant' | 'toolCall' | 'toolResult' | 'summary';

export interface ContextItem {
  kind: ContextItemKind;
  label: string;
  content: string;
  tokens: number;
  entryId?: number;
  reason?: 'compacted' | 'reset' | 'excluded';
  truncated?: boolean;
}

export interface ContextUsage {
  inputTokens: number;
  outputTokens: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
}

export interface ContextMeter {
  model: string;
  contextWindow: number;
  maxOutputTokens: number;
  usedTokens: number;
  availableTokens: number;
  estimated: boolean;
  latestCallId?: string;
}

export interface ModelCallSummary {
  id: string;
  model: string;
  kind: 'generation' | 'compaction';
  status: 'running' | 'completed' | 'failed' | 'aborted' | 'interrupted';
  startedAt: number;
  durationMs?: number;
  ttftMs?: number;
  stopReason?: string;
  contextWindow: number;
  maxOutputTokens: number;
  usage?: ContextUsage;
  estimate: {
    inputTokens: number;
    outputTokens: number;
    excludedTokens: number;
    byKind: Partial<Record<ContextItemKind, number>>;
  };
  detailsAvailable: boolean;
}

export interface ModelCallDetail {
  summary: ModelCallSummary;
  input: ContextItem[];
  output: ContextItem[];
  excluded: ContextItem[];
}

export interface SessionContext {
  context: ContextMeter;
  usage: ContextUsage;
  modelCalls: ModelCallSummary[];
  entries: ContextItem[];
  excluded: ContextItem[];
}

export interface ChatSnapshot {
  model: string;
  context?: ContextMeter;
  skill?: string;
  enabledTools?: string[];
  busy: boolean;
  partial: string;
  tools: {name: string; status: string; id?: number; details?: unknown}[];
  tokens: number;
  cost: number;
  compacting: boolean;
  failure?: string;
  messages: ChatMessage[];
  before?: number;
}
