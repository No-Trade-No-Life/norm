import { CheckIcon, CopyIcon, Loader2Icon, PlusIcon, Trash2Icon } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';

import { consumerError } from '../api';
import { BillBar, type Bill } from '../components/call-bill';
import { ModelPicker } from '../components/model-picker';
import { UpstreamPicker } from '../components/upstream-picker';
import { Empty, ErrorNote, ToolIntro } from '../components/page';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../components/ui/select';
import { Textarea } from '../components/ui/textarea';
import { consumerResponse } from '../consumer-key';
import { useI18n } from '../i18n';
import { useIdentity } from '../identity-context';
import { candidateModels } from '../lib/catalog';
import { pinnedProviderHeaders } from '../lib/upstreams';
import { useModelCatalog } from '../queries';

type QuestionKind = 'noul' | 'choice' | 'score';

type DraftQuestion = {
  id: string;
  key: string;
  type: QuestionKind;
  instructions: string;
  /** `choice`: `key: description` per line; `score`: one level per line; `noul`: optional `true: ...` / `false: ...`. */
  criteriaText: string;
};

type DecisionAnswerItem =
  | { type: 'noul'; noul: number; confidence: number }
  | { type: 'choice'; choice: string; probabilities: Record<string, number>; confidence: number }
  | {
      type: 'score';
      score: number;
      probabilities: Record<string, number>;
      legend: Record<string, string>;
      confidence: number;
    }
  | { type: 'refusal' };

type DecisionOutcome = {
  model: string;
  answers: Record<string, DecisionAnswerItem>;
  usage: { input_tokens: number; cached_tokens: number; output_tokens: number; total_tokens: number };
  raw: unknown;
};

const DEFAULT_QUESTIONS: DraftQuestion[] = [
  {
    id: 'q1',
    key: 'is_urgent',
    type: 'noul',
    instructions: 'Does this message require urgent attention?',
    criteriaText: '',
  },
  {
    id: 'q2',
    key: 'route',
    type: 'choice',
    instructions: 'Which team should handle this request?',
    criteriaText: 'billing: Invoices, charges, and refunds\ntechnical: Bugs, outages, and errors\nother: General inquiries',
  },
  {
    id: 'q3',
    key: 'severity',
    type: 'score',
    instructions: 'How severe is the customer impact?',
    criteriaText: 'Low: minor question\nMedium: degraded with workaround\nHigh: critical workflow blocked',
  },
];

function buildQuestionsPayload(drafts: DraftQuestion[]): Record<string, unknown> | string {
  const out: Record<string, unknown> = {};
  for (const draft of drafts) {
    const key = draft.key.trim();
    const instructions = draft.instructions.trim();
    if (!key || !instructions) return 'dec.need_question';
    if (draft.type === 'noul') {
      const lines = draft.criteriaText
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      const criteria: Record<string, string> = {};
      for (const line of lines) {
        const idx = line.indexOf(':');
        if (idx > 0) {
          const k = line.slice(0, idx).trim().toLowerCase();
          const v = line.slice(idx + 1).trim();
          if ((k === 'true' || k === 'false') && v) criteria[k] = v;
        }
      }
      out[key] = {
        type: 'noul',
        instructions,
        ...(Object.keys(criteria).length > 0 ? { criteria } : {}),
      };
    } else if (draft.type === 'choice') {
      const criteria: Record<string, string> = {};
      for (const raw of draft.criteriaText.split('\n')) {
        const line = raw.trim();
        if (!line) continue;
        const idx = line.indexOf(':');
        if (idx > 0) {
          const opt = line.slice(0, idx).trim();
          if (opt) criteria[opt] = line.slice(idx + 1).trim();
        } else {
          criteria[line] = '';
        }
      }
      if (Object.keys(criteria).length < 2) return 'dec.need_options';
      out[key] = { type: 'choice', instructions, criteria };
    } else {
      const levels = draft.criteriaText
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      if (levels.length < 2) return 'dec.need_levels';
      out[key] = { type: 'score', instructions, criteria: levels };
    }
  }
  return Object.keys(out).length > 0 ? out : 'dec.need_question';
}

function pct(p: number): string {
  return `${(p * 100).toFixed(1)}%`;
}

/**
 * 决策模型试调页：`POST /v1/decisions`（统一 System One 字典键控方言）。
 *
 * 支持一次对共享 `state` 并发评估多个 `noul` / `choice` / `score` 封闭式问题，
 * 可视化展示每个问题的校准概率分布、置信度与真实单次账单。
 */
export function DecisionsPage() {
  const { t } = useI18n();
  const { identity } = useIdentity();
  const catalog = useModelCatalog(true);
  const options = useMemo(() => candidateModels(catalog.data, { kind: 'decision' }), [catalog.data]);

  const [model, setModel] = useState('jev-1.14');
  const [providerId, setProviderId] = useState('');
  const [stateText, setStateText] = useState(
    'My checkout page has been returning HTTP 500 for all users for the past hour and we are losing orders.',
  );
  const [questions, setQuestions] = useState<DraftQuestion[]>(DEFAULT_QUESTIONS);
  const [outcome, setOutcome] = useState<DecisionOutcome | null>(null);
  const [bill, setBill] = useState<Bill | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [copiedJson, setCopiedJson] = useState(false);

  useEffect(() => {
    if (options.length > 0) setModel((current) => (options.includes(current) ? current : options[0]));
  }, [options]);

  const updateQuestion = (id: string, patch: Partial<DraftQuestion>) => {
    setQuestions((prev) => prev.map((q) => (q.id === id ? { ...q, ...patch } : q)));
  };

  const addQuestion = () => {
    const nextIdx = questions.length + 1;
    setQuestions((prev) => [
      ...prev,
      {
        id: `q_${Date.now()}_${nextIdx}`,
        key: `q${nextIdx}`,
        type: 'noul',
        instructions: '',
        criteriaText: '',
      },
    ]);
  };

  const removeQuestion = (id: string) => {
    setQuestions((prev) => (prev.length <= 1 ? prev : prev.filter((q) => q.id !== id)));
  };

  const run = async () => {
    setError(null);
    const trimmedModel = model.trim();
    if (!trimmedModel) return setError(t('dec.need_model'));
    const trimmedState = stateText.trim();
    if (!trimmedState) return setError(t('dec.need_state'));

    let statePayload: unknown = trimmedState;
    if ((trimmedState.startsWith('{') && trimmedState.endsWith('}')) || (trimmedState.startsWith('[') && trimmedState.endsWith(']'))) {
      try {
        statePayload = JSON.parse(trimmedState);
      } catch {
        statePayload = trimmedState;
      }
    }

    const built = buildQuestionsPayload(questions);
    if (typeof built === 'string') return setError(t(built as Parameters<typeof t>[0]));

    setRunning(true);
    try {
      const response = await consumerResponse({
        address: identity.address,
        path: '/v1/decisions',
        method: 'POST',
        headers: pinnedProviderHeaders(providerId),
        body: JSON.stringify({ model: trimmedModel, state: statePayload, questions: built }),
      });
      if (!response.ok) throw await consumerError(response);
      const data = (await response.json()) as {
        model?: string;
        answers?: Record<string, DecisionAnswerItem>;
        usage?: { input_tokens?: number; cached_tokens?: number; output_tokens?: number; total_tokens?: number };
        norm?: Bill;
      };
      setOutcome({
        model: data.model ?? trimmedModel,
        answers: data.answers ?? {},
        usage: {
          input_tokens: data.usage?.input_tokens ?? 0,
          cached_tokens: data.usage?.cached_tokens ?? 0,
          output_tokens: data.usage?.output_tokens ?? 0,
          total_tokens: data.usage?.total_tokens ?? 0,
        },
        raw: data,
      });
      setBill(data.norm ?? null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setRunning(false);
    }
  };

  const copyRaw = async () => {
    if (!outcome) return;
    await navigator.clipboard.writeText(JSON.stringify(outcome.raw, null, 2));
    setCopiedJson(true);
    window.setTimeout(() => setCopiedJson(false), 1500);
  };

  return (
    <div className="flex flex-col gap-5">
      <ToolIntro
        description={t('dec.desc')}
        actions={<code className="text-[11px] text-muted-foreground">POST /v1/decisions</code>}
      />

      {error ? <ErrorNote title={t('dec.failed')} message={error} /> : null}

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <div className="flex flex-col gap-4 rounded-xl border border-border bg-card p-4 lg:col-span-5">
          <ModelPicker
            label={t('dec.model')}
            value={model}
            onChange={setModel}
            options={options}
            placeholder={t('dec.model_placeholder')}
            status={
              catalog.isPending
                ? t('tool.models_loading')
                : options.length > 0
                  ? `${options.length} decision models`
                  : t('dec.empty_desc')
            }
          />

          <UpstreamPicker
            value={providerId}
            onChange={setProviderId}
            catalog={catalog.data}
            model={model}
          />

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="decision-state">{t('dec.state')}</Label>
            <Textarea
              id="decision-state"
              rows={4}
              value={stateText}
              onChange={(e) => setStateText(e.target.value)}
              placeholder={t('dec.state_placeholder')}
              className="font-mono text-xs"
            />
          </div>

          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <Label>{t('dec.questions')}</Label>
              <Button size="sm" variant="outline" onClick={addQuestion} type="button">
                <PlusIcon className="mr-1 size-3.5" />
                {t('dec.add_question')}
              </Button>
            </div>

            {questions.map((q) => (
              <div key={q.id} className="flex flex-col gap-2 rounded-lg border border-border/80 bg-muted/20 p-3">
                <div className="flex items-center gap-2">
                  <Input
                    value={q.key}
                    onChange={(e) => updateQuestion(q.id, { key: e.target.value })}
                    placeholder="question_key"
                    className="h-8 font-mono text-xs"
                  />
                  <Select value={q.type} onValueChange={(v) => v && updateQuestion(q.id, { type: v as QuestionKind })}>
                    <SelectTrigger className="h-8 w-28 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="noul">noul</SelectItem>
                      <SelectItem value="choice">choice</SelectItem>
                      <SelectItem value="score">score</SelectItem>
                    </SelectContent>
                  </Select>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    type="button"
                    disabled={questions.length <= 1}
                    onClick={() => removeQuestion(q.id)}
                  >
                    <Trash2Icon className="size-3.5" />
                  </Button>
                </div>

                <Input
                  value={q.instructions}
                  onChange={(e) => updateQuestion(q.id, { instructions: e.target.value })}
                  placeholder={t('dec.instructions_placeholder')}
                  className="h-8 text-xs"
                />

                <Textarea
                  rows={q.type === 'noul' ? 2 : 3}
                  value={q.criteriaText}
                  onChange={(e) => updateQuestion(q.id, { criteriaText: e.target.value })}
                  placeholder={
                    q.type === 'noul'
                      ? t('dec.criteria_noul_hint')
                      : q.type === 'choice'
                        ? t('dec.criteria_choice_hint')
                        : t('dec.criteria_score_hint')
                  }
                  className="font-mono text-xs"
                />
              </div>
            ))}
          </div>

          <Button onClick={run} disabled={running} className="w-full">
            {running ? <Loader2Icon className="mr-2 size-4 animate-spin" /> : null}
            {running ? t('dec.running') : t('dec.run')}
          </Button>
        </div>

        <div className="flex flex-col gap-4 rounded-xl border border-border bg-card p-4 lg:col-span-7">
          <BillBar bill={bill} empty="POST /v1/decisions" />

          {!outcome ? (
            <Empty>{t('dec.empty_desc')}</Empty>
          ) : (
            <div className="flex flex-col gap-4">
              <div className="flex items-center justify-between border-b border-border pb-2">
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Badge variant="outline" className="font-mono">
                    {outcome.model}
                  </Badge>
                  <span>
                    {t('dec.usage_summary', {
                      input: String(outcome.usage.input_tokens),
                      cached: String(outcome.usage.cached_tokens),
                    })}
                  </span>
                </div>
                <Button size="sm" variant="ghost" onClick={copyRaw} type="button">
                  {copiedJson ? <CheckIcon className="mr-1 size-3.5" /> : <CopyIcon className="mr-1 size-3.5" />}
                  JSON
                </Button>
              </div>

              <div className="flex flex-col gap-3">
                {Object.entries(outcome.answers).map(([key, ans]) => (
                  <div key={key} className="flex flex-col gap-2 rounded-lg border border-border p-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <code className="font-mono text-xs font-medium">{key}</code>
                        <Badge variant="secondary" className="text-[10px]">
                          {ans.type}
                        </Badge>
                      </div>
                      {ans.type !== 'refusal' ? (
                        <span className="text-xs text-muted-foreground">
                          {t('dec.confidence')}: <strong className="text-foreground">{pct(ans.confidence)}</strong>
                        </span>
                      ) : null}
                    </div>

                    {ans.type === 'noul' ? (
                      <div className="flex flex-col gap-1">
                        <div className="flex justify-between text-xs">
                          <span>P(true) = {pct(ans.noul)}</span>
                          <span className="text-muted-foreground">P(false) = {pct(1 - ans.noul)}</span>
                        </div>
                        <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                          <div className="h-full bg-foreground transition-all" style={{ width: pct(ans.noul) }} />
                        </div>
                      </div>
                    ) : ans.type === 'choice' ? (
                      <div className="flex flex-col gap-1.5">
                        <div className="text-xs">
                          {t('dec.selected')}: <Badge variant="default" className="ml-1 font-mono">{ans.choice}</Badge>
                        </div>
                        {Object.entries(ans.probabilities)
                          .sort((a, b) => b[1] - a[1])
                          .map(([opt, prob]) => (
                            <div key={opt} className="flex items-center gap-2 text-xs">
                              <span className="w-28 truncate font-mono">{opt}</span>
                              <div className="h-2 flex-1 overflow-hidden rounded-full bg-muted">
                                <div className="h-full bg-foreground/80" style={{ width: pct(prob) }} />
                              </div>
                              <span className="w-12 text-right font-mono tabular-nums">{pct(prob)}</span>
                            </div>
                          ))}
                      </div>
                    ) : ans.type === 'score' ? (
                      <div className="flex flex-col gap-1.5">
                        <div className="text-xs">
                          {t('dec.score')}: <strong className="font-mono text-sm">{ans.score.toFixed(3)}</strong>
                        </div>
                        {Object.entries(ans.probabilities)
                          .sort((a, b) => Number(a[0]) - Number(b[0]))
                          .map(([idx, prob]) => (
                            <div key={idx} className="flex items-center gap-2 text-xs">
                              <span className="w-40 truncate" title={ans.legend[idx] ?? idx}>
                                <code className="mr-1 text-muted-foreground">{idx}</code>
                                {ans.legend[idx] ?? ''}
                              </span>
                              <div className="h-2 flex-1 overflow-hidden rounded-full bg-muted">
                                <div className="h-full bg-foreground/80" style={{ width: pct(prob) }} />
                              </div>
                              <span className="w-12 text-right font-mono tabular-nums">{pct(prob)}</span>
                            </div>
                          ))}
                      </div>
                    ) : (
                      <div className="text-xs text-destructive">{t('dec.refused')}</div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
