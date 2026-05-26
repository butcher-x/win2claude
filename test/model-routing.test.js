import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseModelRewrite, rewriteModelBody } from '../src/backends/model-routing.js';
import { listSupportedWindModels, resolveWindModel } from '../src/protocol/windsurf/model-catalog.js';

describe('backend model routing', () => {
  it('parses comma separated rewrite rules', () => {
    assert.deepEqual(
      parseModelRewrite('claude-opus-4-7=claude-opus-4.6,gpt-5.5:gpt-5.4'),
      {
        'claude-opus-4-7': 'claude-opus-4.6',
        'gpt-5.5': 'gpt-5.4',
      },
    );
  });

  it('rewrites models case-insensitively without mutating the original body', () => {
    const body = { model: 'Claude-Opus-4-7', messages: [] };
    const result = rewriteModelBody(body, { 'claude-opus-4-7': 'claude-opus-4.6' });
    assert.equal(result.changed, true);
    assert.equal(result.originalModel, 'Claude-Opus-4-7');
    assert.equal(result.routedModel, 'claude-opus-4.6');
    assert.equal(result.body.model, 'claude-opus-4.6');
    assert.equal(body.model, 'Claude-Opus-4-7');
  });

  it('resolves external Claude model names separately from Wind model UIDs', () => {
    const haiku = resolveWindModel('claude-haiku-4-5-20251001');
    assert.equal(haiku.ok, true);
    assert.equal(haiku.externalModel, 'claude-4.5-haiku');
    assert.equal(haiku.modelUid, 'MODEL_PRIVATE_11');

    const sonnet = resolveWindModel('claude-sonnet-4-6', { effort: 'high' });
    assert.equal(sonnet.ok, true);
    assert.equal(sonnet.externalModel, 'claude-sonnet-4.6');
    assert.equal(sonnet.modelUid, 'claude-sonnet-4-6');
    assert.equal(sonnet.effort_applied, false);
    assert.equal(sonnet.effort_reason, 'no_windsurf_effort_uid');

    const normal = resolveWindModel('claude-opus-4.6');
    assert.equal(normal.ok, true);
    assert.equal(normal.externalModel, 'claude-opus-4.6');
    assert.equal(normal.modelUid, 'claude-opus-4-6');

    const thinking = resolveWindModel('claude-opus-4.6', { thinking: { type: 'enabled', budget_tokens: 64 } });
    assert.equal(thinking.modelUid, 'claude-opus-4-6-thinking');

    const uidAlias = resolveWindModel('claude-opus-4-6');
    assert.equal(uidAlias.externalModel, 'claude-opus-4.6');
  });

  it('maps Claude Opus 4.7 family names to a concrete Windsurf effort UID', () => {
    const dotted = resolveWindModel('claude-opus-4.7');
    assert.equal(dotted.ok, true);
    assert.equal(dotted.externalModel, 'claude-opus-4.7');
    assert.equal(dotted.modelUid, 'claude-opus-4-7-medium');

    const dashed = resolveWindModel('claude-opus-4-7');
    assert.equal(dashed.ok, true);
    assert.equal(dashed.externalModel, 'claude-opus-4.7');
    assert.equal(dashed.modelUid, 'claude-opus-4-7-medium');

    const claudeCodeOneMillion = resolveWindModel('claude-opus-4-7[1m]');
    assert.equal(claudeCodeOneMillion.ok, true);
    assert.equal(claudeCodeOneMillion.externalModel, 'claude-opus-4.7');
    assert.equal(claudeCodeOneMillion.modelUid, 'claude-opus-4-7-medium');
  });

  it('exposes static catalog metadata separately from account availability', () => {
    const models = listSupportedWindModels();
    const opus = models.find(model => model.id === 'claude-opus-4.7');

    assert.ok(opus);
    assert.equal(opus.provider, 'anthropic');
    assert.equal(opus.source, 'static_catalog');
    assert.equal(opus.windsurf_uid, 'claude-opus-4-7-medium');
    assert.equal(opus.thinking.supported, true);
    assert.deepEqual(opus.effort.supported, ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.equal(opus.effort.windsurf_uids.high, 'claude-opus-4-7-high');
  });

  it('maps Claude Code output_config.effort onto Opus 4.7 Windsurf UID tiers', () => {
    assert.equal(resolveWindModel('claude-opus-4-7', { effort: 'low' }).modelUid, 'claude-opus-4-7-low');
    assert.equal(resolveWindModel('claude-opus-4-7', { effort: 'medium' }).modelUid, 'claude-opus-4-7-medium');
    assert.equal(resolveWindModel('claude-opus-4-7', { effort: 'high' }).modelUid, 'claude-opus-4-7-high');
    assert.equal(resolveWindModel('claude-opus-4-7', { effort: 'xhigh' }).modelUid, 'claude-opus-4-7-xhigh');
    assert.equal(resolveWindModel('claude-opus-4-7', { effort: 'max' }).modelUid, 'claude-opus-4-7-max');
  });

  it('uses captured thinking Opus 4.7 UID tiers when thinking is explicitly enabled', () => {
    const thinking = { type: 'enabled', budget_tokens: 64 };
    assert.equal(resolveWindModel('claude-opus-4-7', { thinking, effort: 'medium' }).modelUid, 'claude-opus-4-7-medium-thinking');
    assert.equal(resolveWindModel('claude-opus-4-7', { thinking, effort: 'high' }).modelUid, 'claude-opus-4-7-high-thinking');
    assert.equal(resolveWindModel('claude-opus-4-7', { thinking, effort: 'xhigh' }).modelUid, 'claude-opus-4-7-xhigh-thinking');
    assert.equal(resolveWindModel('claude-opus-4-7', { thinking, effort: 'max' }).modelUid, 'claude-opus-4-7-max');
  });

  it('passes plausible Windsurf model UIDs through without a local catalog entry', () => {
    const opus47 = resolveWindModel('claude-opus-4-7-high');
    assert.equal(opus47.ok, true);
    assert.equal(opus47.modelUid, 'claude-opus-4-7-high');
    assert.equal(opus47.provider, 'anthropic');
    assert.equal(opus47.passthrough, true);

    const codex = resolveWindModel('gpt-5-3-codex-high');
    assert.equal(codex.ok, true);
    assert.equal(codex.modelUid, 'gpt-5-3-codex-high');
    assert.equal(codex.provider, 'openai');
  });

  it('does not treat unknown Claude-shaped names as Windsurf UIDs', () => {
    const unknown = resolveWindModel('claude-made-up-9-9');
    assert.equal(unknown.ok, false);
    assert.equal(unknown.reason, 'unknown_model');
  });
});
