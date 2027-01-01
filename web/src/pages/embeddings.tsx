import { CheckIcon, ChevronDownIcon, ChevronUpIcon, CopyIcon, Loader2Icon, PlusIcon, Trash2Icon } from 'lucide-react';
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
import { readEmbeddingOutcome, similarityMatrix, type EmbeddingOutcome } from '../lib/embeddings';
import { pinnedProviderHeaders } from '../lib/upstreams';
import { cn } from '../lib/utils';
import { useModelCatalog } from '../queries';

const MAX_INPUT_ROWS = 20;
const ENCODING_FORMATS = ['float', 'base64'] as const;
type EncodingFormat = (typeof ENCODING_FORMATS)[number];

/**
 * 向量嵌入工具页：`POST /v1/embeddings`，独立端点与独立工具面。
 *
 * 支持一次输入 1 到 20 条文本，直连任意 OpenAI 兼容或 Google Gemini 向量嵌入模型；
 * 当返回 ≥ 2 条向量时自动在右侧计算并呈现余弦相似度矩阵，便于即时验证语义聚类与检索区分度。
 */
export function EmbeddingsPage() {
  const { t } = useI18n();
  const { identity } = useIdentity();
  const catalog = useModelCatalog(true);
  const options = useMemo(() => candidateModels(catalog.data, { kind: 'embedding' }), [catalog.data]);

  const [model, setModel] = useState('text-embedding-3-small');
  const [providerId, setProviderId] = useState('');
  const [inputs, setInputs] = useState<string[]>(['', '']);
  const [dimensions, setDimensions] = useState('');
  const [encodingFormat, setEncodingFormat] = useState<EncodingFormat>('float');
  const [outcome, setOutcome] = useState<EmbeddingOutcome | null>(null);
  const [submittedTexts, setSubmittedTexts] = useState<string[]>([]);
  const [bill, setBill] = useState<Bill | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [copiedAll, setCopiedAll] = useState(false);
  const [copiedRow, setCopiedRow] = useState<number | null>(null);
  const [expandedRow, setExpandedRow] = useState<number | null>(null);

  useEffect(() => {
    if (options.length > 0) setModel((current) => (options.includes(current) ? current : options[0]));
  }, [options]);

  const matrix = useMemo(
    () => (outcome && outcome.vectors.length >= 2 ? similarityMatrix(outcome.vectors) : null),
    [outcome],
  );

  const updateRow = (index: number, value: string) => {
    setInputs((prev) => prev.map((item, i) => (i === index ? value : item)));
  };

  const addRow = () => {
    setInputs((prev) => (prev.length >= MAX_INPUT_ROWS ? prev : [...prev, '']));
  };

  const removeRow = (index: number) => {
    setInputs((prev) => (prev.length <= 1 ? [''] : prev.filter((_, i) => i !== index)));
  };

  const run = async () => {
    setError(null);
    const trimmedModel = model.trim();
    if (!trimmedModel) return setError(t('emb.need_model'));

    const activeInputs = inputs.map((item) => item.trim()).filter((item) => item.length > 0);
    if (activeInputs.length === 0) return setError(t('emb.need_input'));

    let parsedDimensions: number | undefined;
    const dimText = dimensions.trim();
    if (dimText.length > 0) {
      const value = Number(dimText);
      if (!Number.isInteger(value) || value <= 0 || value > 16384) {
        return setError(t('emb.dimensions_invalid'));
      }
      parsedDimensions = value;
    }

    setRunning(true);
    setOutcome(null);
    setBill(null);
    setExpandedRow(null);

    try {
      const payloadBody: Record<string, unknown> = {
        model: trimmedModel,
        input: activeInputs.length === 1 ? activeInputs[0] : activeInputs,
        ...(parsedDimensions === undefined ? {} : { dimensions: parsedDimensions }),
        ...(encodingFormat === 'float' ? {} : { encoding_format: encodingFormat }),
      };
      const response = await consumerResponse({
        address: identity.address,
        path: '/v1/embeddings',
        method: 'POST',
        headers: pinnedProviderHeaders(providerId),
        body: JSON.stringify(payloadBody),
      });
      if (!response.ok) throw await consumerError(response);

      const payload = (await response.json()) as { norm?: Bill };
      const parsed = readEmbeddingOutcome(payload);
      setSubmittedTexts(activeInputs);
      setOutcome(parsed);
      if (payload.norm) setBill(payload.norm);
      if (parsed.vectors.length === 0) setError(t('emb.empty_result'));
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setRunning(false);
    }
  };

  const copyAllJson = async () => {
    if (!outcome) return;
    const content = JSON.stringify(
      {
        model: outcome.model,
        data: outcome.vectors.map((row) => ({
          index: row.index,
          embedding: row.rawBase64 ?? row.values,
        })),
        usage: {
          prompt_tokens: outcome.promptTokens,
          total_tokens: outcome.totalTokens,
        },
      },
      null,
      2,
    );
    await navigator.clipboard.writeText(content);
    setCopiedAll(true);
    setTimeout(() => setCopiedAll(false), 1800);
  };

  const copySingleRow = async (index: number) => {
    const row = outcome?.vectors.find((item) => item.index === index);
    if (!row) return;
    await navigator.clipboard.writeText(row.rawBase64 ?? JSON.stringify(row.values));
    setCopiedRow(index);
    setTimeout(() => setCopiedRow((curr) => (curr === index ? null : curr)), 1800);
  };

  const statusText = catalog.isPending
    ? t('tool.models_loading')
    : options.length > 0
      ? t('emb.models_ready', { count: options.length })
      : t('emb.models_empty');

  return (
    <div className="flex min-h-full flex-col gap-4">
      <ToolIntro
        description={t('emb.desc')}
        actions={<code className="text-[11px] text-muted-foreground">{t('emb.entry')}</code>}
      />

      <div className="grid gap-4 lg:min-h-0 lg:flex-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)]">
        <section className="flex flex-col gap-3 rounded-xl border border-border bg-card p-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <ModelPicker
              value={model}
              onChange={setModel}
              options={options}
              placeholder="text-embedding-3-small"
              status={statusText}
            />
            <UpstreamPicker
              value={providerId}
              onChange={setProviderId}
              catalog={catalog.data}
              model={model}
            />
          </div>

          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <Label>{t('emb.inputs')}</Label>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={addRow}
                disabled={inputs.length >= MAX_INPUT_ROWS}
              >
                <PlusIcon className="size-3.5" />
                {t('emb.add_input')}
              </Button>
            </div>
            <div className="flex flex-col gap-2">
              {inputs.map((text, index) => (
                <div key={index} className="flex items-start gap-1.5">
                  <span className="mt-2 w-6 shrink-0 text-right font-mono text-[11px] text-muted-foreground">
                    #{index + 1}
                  </span>
                  <Textarea
                    value={text}
                    onChange={(event) => updateRow(index, event.target.value)}
                    placeholder={
                      index === 0
                        ? t('emb.input_placeholder_1')
                        : index === 1
                          ? t('emb.input_placeholder_2')
                          : t('emb.input_placeholder_n')
                    }
                    rows={2}
                    className="min-h-14 flex-1 resize-y text-xs"
                    onKeyDown={(event) => {
                      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                        event.preventDefault();
                        void run();
                      }
                    }}
                  />
                  {inputs.length > 1 ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      className="mt-1 shrink-0 text-muted-foreground hover:text-destructive"
                      aria-label={t('emb.remove_input')}
                      onClick={() => removeRow(index)}
                    >
                      <Trash2Icon className="size-3.5" />
                    </Button>
                  ) : null}
                </div>
              ))}
            </div>
            <p className="text-[11px] text-muted-foreground">{t('emb.inputs_hint')}</p>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="emb-dimensions">{t('emb.dimensions')}</Label>
              <Input
                id="emb-dimensions"
                type="number"
                min={1}
                max={16384}
                step={1}
                value={dimensions}
                onChange={(event) => setDimensions(event.target.value)}
                placeholder={t('emb.dimensions_placeholder')}
                className="font-mono text-xs"
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label>{t('emb.encoding_format')}</Label>
              <Select
                value={encodingFormat}
                onValueChange={(next) => setEncodingFormat(String(next) as EncodingFormat)}
                items={ENCODING_FORMATS.map((fmt) => ({ value: fmt, label: fmt }))}
              >
                <SelectTrigger className="font-mono text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ENCODING_FORMATS.map((fmt) => (
                    <SelectItem key={fmt} value={fmt}>
                      <span className="font-mono text-xs">{fmt}</span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          {error ? <ErrorNote title={t('emb.failed')} message={error} /> : null}

          <div className="flex items-center justify-end">
            <Button onClick={() => void run()} disabled={running}>
              {running ? <Loader2Icon className="animate-spin" /> : null}
              {running ? t('emb.running') : t('emb.run')}
            </Button>
          </div>
        </section>

        <section className="flex min-h-[26rem] flex-col rounded-xl border border-border bg-card lg:min-h-0">
          <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold">{t('emb.results')}</h2>
              {outcome ? (
                <>
                  <Badge variant="outline" className="font-mono text-[10px]">
                    {outcome.model}
                  </Badge>
                  <Badge variant="secondary" className="font-mono text-[10px] tabular-nums">
                    {t('emb.summary_badge', {
                      count: outcome.vectors.length,
                      dims: outcome.vectors[0]?.dimensions ?? 0,
                      tokens: outcome.promptTokens.toLocaleString('en-US'),
                    })}
                  </Badge>
                </>
              ) : null}
            </div>
            {outcome && outcome.vectors.length > 0 ? (
              <Button size="xs" variant="outline" onClick={() => void copyAllJson()}>
                {copiedAll ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
                {copiedAll ? t('action.copied') : t('emb.copy_json')}
              </Button>
            ) : null}
          </header>

          <div className="flex flex-1 flex-col gap-4 overflow-y-auto px-3 py-3">
            {outcome && outcome.vectors.length > 0 ? (
              <>
                {matrix ? (
                  <div className="flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-xs font-semibold">{t('emb.similarity_title')}</h3>
                      <span className="text-[11px] text-muted-foreground">{t('emb.similarity_hint')}</span>
                    </div>
                    <div className="overflow-x-auto rounded-lg border border-border">
                      <table className="w-full border-collapse text-center font-mono text-[11px] tabular-nums">
                        <thead>
                          <tr className="border-b border-border bg-muted/40">
                            <th className="px-2 py-1.5 text-left text-muted-foreground">#</th>
                            {outcome.vectors.map((row) => (
                              <th key={row.index} className="px-2 py-1.5 font-medium">
                                #{row.index + 1}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {matrix.map((rowScores, i) => (
                            <tr key={i} className="border-b border-border/60 last:border-b-0">
                              <td className="bg-muted/30 px-2 py-1.5 text-left font-medium text-muted-foreground">
                                #{outcome.vectors[i].index + 1}
                              </td>
                              {rowScores.map((score, j) => {
                                const isDiag = i === j;
                                const strength =
                                  score === null ? 0 : Math.max(0, Math.min(1, (score + 1) / 2));
                                return (
                                  <td
                                    key={j}
                                    className={cn(
                                      'px-2 py-1.5',
                                      isDiag ? 'text-muted-foreground' : 'font-medium text-foreground',
                                    )}
                                    style={
                                      isDiag || score === null
                                        ? undefined
                                        : {
                                            backgroundColor: `color-mix(in oklab, var(--primary) ${Math.round(
                                              strength * 28,
                                            )}%, transparent)`,
                                          }
                                    }
                                  >
                                    {score === null ? '—' : score.toFixed(4)}
                                  </td>
                                );
                              })}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ) : null}

                <div className="flex flex-col gap-2">
                  <h3 className="text-xs font-semibold">{t('emb.vectors_title')}</h3>
                  <ul className="flex flex-col gap-2">
                    {outcome.vectors.map((row) => {
                      const expanded = expandedRow === row.index;
                      const preview = row.values
                        .slice(0, 8)
                        .map((v) => v.toFixed(5))
                        .join(', ');
                      const textSnippet = submittedTexts[row.index] ?? '';
                      return (
                        <li
                          key={row.index}
                          className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/20 p-2.5"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-2">
                              <Badge variant="secondary" className="font-mono text-[10px]">
                                #{row.index + 1}
                              </Badge>
                              {textSnippet ? (
                                <span className="max-w-xs truncate text-xs text-foreground" title={textSnippet}>
                                  {textSnippet}
                                </span>
                              ) : null}
                            </div>
                            <div className="flex items-center gap-1.5">
                              <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                                {row.dimensions}d · ‖v‖₂={row.norm.toFixed(4)}
                              </span>
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                onClick={() => void copySingleRow(row.index)}
                              >
                                {copiedRow === row.index ? (
                                  <CheckIcon className="size-3" />
                                ) : (
                                  <CopyIcon className="size-3" />
                                )}
                              </Button>
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                onClick={() => setExpandedRow(expanded ? null : row.index)}
                              >
                                {expanded ? (
                                  <ChevronUpIcon className="size-3.5" />
                                ) : (
                                  <ChevronDownIcon className="size-3.5" />
                                )}
                              </Button>
                            </div>
                          </div>
                          {row.rawBase64 ? (
                            <code className="block truncate rounded bg-background/70 px-2 py-1 font-mono text-[10px] text-muted-foreground">
                              {expanded ? row.rawBase64 : `${row.rawBase64.slice(0, 96)}…`}
                            </code>
                          ) : (
                            <code className="block break-all rounded bg-background/70 px-2 py-1 font-mono text-[10px] text-muted-foreground">
                              {expanded
                                ? `[${row.values.join(', ')}]`
                                : `[${preview}${row.values.length > 8 ? ', …' : ''}]`}
                            </code>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              </>
            ) : (
              <Empty className="border-0">{running ? t('emb.running') : t('emb.empty')}</Empty>
            )}
          </div>

          <BillBar bill={bill} empty={t('tool.bill_empty')} />
        </section>
      </div>
    </div>
  );
}
