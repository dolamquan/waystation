import { beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => ({ supportedModels: vi.fn(), query: vi.fn(), close: vi.fn() }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: sdk.query }));
const { ClaudeModels, modelOptions } = await import('../daemon/managed/claudeModels.ts');
const { chooseEngine, isNewer, newest, versionOf } = await import('../daemon/managed/claudeEngine.ts');

const OPUS = { value: 'opus', resolvedModel: 'claude-opus-9', displayName: 'Opus 9' };

describe('which Claude Code runs agents', () => {
  it('uses the installed one only when it is newer than the SDK\'s copy', () => {
    const installed = { path: 'C:/claude.exe', version: '2.1.358' };
    expect(chooseEngine('2.1.287', installed)).toEqual(installed);
    for (const bundled of ['2.1.358', '2.2.0', '10.0.0']) expect(chooseEngine(bundled, installed), bundled).toEqual({ version: bundled });
    expect(chooseEngine('2.1.287', undefined)).toEqual({ version: '2.1.287' });
    expect(chooseEngine(undefined, installed)).toEqual({ version: undefined });
  });

  it('prefers the newest of several installed copies', () => {
    const [npm, native] = [{ path: 'npm', version: '2.1.200' }, { path: 'native', version: '2.1.358' }];
    expect(newest([npm, native])).toEqual(native);
    expect(newest([native, npm])).toEqual(native);
    expect(newest([])).toBeUndefined();
  });

  it('compares versions by number', () => {
    expect(isNewer('2.1.100', '2.1.99')).toBe(true);
    expect(isNewer('2.1.99', '2.1.100')).toBe(false);
    expect(versionOf('2.1.358 (Claude Code)')).toBe('2.1.358');
    expect(versionOf('not a version')).toBeUndefined();
  });
});

describe('the live Claude model list', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.WAYSTATION_CLAUDE_ENGINE = 'bundled';
    sdk.query.mockReturnValue({ supportedModels: sdk.supportedModels, close: sdk.close });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it('offers exact ids once each, without the default entry', () => {
    expect(modelOptions([{ value: 'default', resolvedModel: 'claude-opus-9', displayName: 'Default' }, OPUS, { value: 'claude-opus-9', displayName: 'Opus 9' }, { value: 'new', displayName: 'New' }]))
      .toEqual([{ id: 'claude-opus-9', label: 'Opus 9' }, { id: 'new', label: 'New' }]);
  });

  it('keeps a model that is only listed as the default', () => {
    expect(modelOptions([{ value: 'default', resolvedModel: 'claude-opus-9', displayName: 'Default' }, { value: 'sonnet', resolvedModel: 'claude-sonnet-9', displayName: 'Sonnet 9' }]))
      .toEqual([{ id: 'claude-sonnet-9', label: 'Sonnet 9' }, { id: 'claude-opus-9', label: 'claude-opus-9' }]);
  });

  it('reads once for menus opened together, sends no prompt and closes the session', async () => {
    sdk.supportedModels.mockResolvedValue([OPUS]);
    const models = new ClaudeModels();
    const [first] = await Promise.all([models.read(), models.read()]);
    await models.read();
    expect(first.models).toEqual([{ id: 'claude-opus-9', label: 'Opus 9' }]);
    expect(sdk.query).toHaveBeenCalledTimes(1);
    expect(sdk.query.mock.calls[0]![0].options).toMatchObject({ tools: [], persistSession: false });
    expect(sdk.close).toHaveBeenCalledTimes(1);
  });

  it('reports nothing when Claude cannot answer, so the built-in list is shown', async () => {
    sdk.supportedModels.mockRejectedValue(new Error('signed out'));
    const models = new ClaudeModels();
    expect((await models.read()).models).toEqual([]);
    await models.read();
    expect(sdk.query).toHaveBeenCalledTimes(1);
  });
});
