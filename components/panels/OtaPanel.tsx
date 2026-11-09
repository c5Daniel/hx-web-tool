import React, { useRef, useState } from 'react';
import { Gateway } from '../../hooks/useGateway';
import { MessageKey, useI18n } from '../../i18n';
import { loadMcuImage, McuImage } from '../../utils/mcuImage';
import { OtaProgress, runOta } from '../../utils/ops/ota';
import { DashboardCard } from '../DashboardCard';
import { Button, Checkbox, Field, Hint, KV, TextInput } from '../controls';
import { failure, Outcome, OutcomeView } from './outcome';

interface Loaded {
  name: string;
  image: McuImage;
}

/** Upload speed and time left, from when the upload stage started. */
function rateText(p: OtaProgress, startedAt: number | null, t: ReturnType<typeof useI18n>['t']): string | null {
  if (p.stage !== 'upload' || !p.sent || !p.total || startedAt === null) return null;
  const secs = (Date.now() - startedAt) / 1000;
  if (secs < 1) return null;
  const bps = p.sent / secs;
  return t('ota.rate', { rate: (bps / 1024).toFixed(1), eta: Math.ceil((p.total - p.sent) / bps) });
}

const ProgressView: React.FC<{ progress: OtaProgress; startedAt: number | null }> = ({ progress, startedAt }) => {
  const { t } = useI18n();
  const pct = progress.stage === 'upload' && progress.total ? Math.floor(((progress.sent ?? 0) * 100) / progress.total) : null;
  const rate = rateText(progress, startedAt, t);
  return (
    <div className="mt-3 space-y-1">
      <div className="flex justify-between text-xs text-slate-400">
        <span>{t(`ota.stage.${progress.stage}` as MessageKey)}</span>
        {pct !== null && (
          <span className="font-mono">
            {pct}% ({progress.sent}/{progress.total})
          </span>
        )}
      </div>
      <div className="h-2 rounded-full bg-slate-900 border border-slate-700 overflow-hidden">
        <div
          className={`h-full bg-blue-500 transition-all ${pct === null ? 'animate-pulse w-full opacity-40' : ''}`}
          style={pct === null ? undefined : { width: `${pct}%` }}
        />
      </div>
      {rate && <div className="text-xs text-slate-500">{rate}</div>}
    </div>
  );
};

const OtaCard: React.FC<{ gw: Gateway; idle: boolean }> = ({ gw, idle }) => {
  const { t } = useI18n();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [skipEnter, setSkipEnter] = useState(false);
  const [muteBus, setMuteBus] = useState(false);
  const [bootTimeout, setBootTimeout] = useState(90);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<OtaProgress | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const uploadStart = useRef<number | null>(null);

  const onFile = async (file: File | undefined) => {
    setLoaded(null);
    setFileError(null);
    setOutcome(null);
    if (!file) return;
    setReading(true);
    try {
      const image = await loadMcuImage(new Uint8Array(await file.arrayBuffer()));
      setLoaded({ name: file.name, image });
    } catch (e) {
      setFileError((e as Error).message);
    } finally {
      setReading(false);
    }
  };

  const onProgress = (p: OtaProgress) => {
    if (p.stage === 'upload' && p.sent === 0) uploadStart.current = Date.now();
    setProgress(p);
  };

  const doRun = async () => {
    if (!loaded) return;
    setOutcome(null);
    setProgress(null);
    uploadStart.current = null;
    setRunning(true);
    const r = await gw.run(t('ota.title'), (ctx) => runOta(ctx, loaded.image, { skipEnter, muteBus, bootTimeoutS: bootTimeout }, onProgress));
    setRunning(false);
    setProgress(null);
    if (!r.ok) return setOutcome(failure(r, t));
    const { oldVersion, newVersion, unchanged } = r.value;
    if (unchanged) setOutcome({ tone: 'warn', text: t('ota.unchanged', { v: newVersion }) });
    else if (oldVersion === null) setOutcome({ tone: 'ok', text: t('ota.doneSkip', { new: newVersion }) });
    else setOutcome({ tone: 'ok', text: t('ota.done', { old: oldVersion, new: newVersion }) });
  };

  return (
    <DashboardCard title={t('ota.title')} accent="blue">
      <Field label={t('ota.file')} error={fileError ? t('ota.badFile', { e: fileError }) : null}>
        <input
          type="file"
          accept=".bin,application/octet-stream"
          disabled={running}
          onChange={(e) => void onFile(e.target.files?.[0])}
          className="block w-full text-sm text-slate-300 file:mr-3 file:px-3 file:py-1.5 file:rounded-md file:border file:border-slate-600 file:bg-slate-700 file:text-slate-100 file:text-sm hover:file:bg-slate-600 disabled:opacity-50"
        />
      </Field>
      {reading && <p className="mt-2 text-xs text-slate-500">{t('ota.reading')}</p>}
      {loaded && (
        <div className="mt-3">
          <KV label={t('ota.fileName')} value={loaded.name} />
          <KV label={t('ota.version')} value={loaded.image.version} />
          <KV label={t('ota.size')} value={t('ota.bytes', { n: loaded.image.size })} />
          <KV label={t('ota.hash')} value={`${loaded.image.hashHex.slice(0, 32)}…`} />
        </div>
      )}

      <div className="mt-4 space-y-2">
        <div>
          <Checkbox label={t('ota.skipEnter')} checked={skipEnter} onChange={setSkipEnter} disabled={running} />
        </div>
        <div>
          <Checkbox label={t('ota.muteBus')} checked={muteBus} onChange={setMuteBus} disabled={running} />
        </div>
        <Field label={t('ota.bootTimeout')} className="w-48">
          <TextInput
            type="number"
            min={10}
            value={bootTimeout}
            disabled={running}
            onChange={(e) => setBootTimeout(Math.max(10, Number(e.target.value) || 90))}
          />
        </Field>
      </div>

      <div className="mt-3 flex gap-2">
        <Button onClick={() => void doRun()} disabled={!idle || !loaded}>
          {t('ota.run')}
        </Button>
        {running && (
          <Button variant="ghost" onClick={gw.cancel}>
            {t('ota.cancel')}
          </Button>
        )}
      </div>
      {progress && <ProgressView progress={progress} startedAt={uploadStart.current} />}
      <OutcomeView outcome={outcome} />
      <Hint>{t('ota.hint')}</Hint>
    </DashboardCard>
  );
};

export const OtaPanel: React.FC<{ gw: Gateway }> = ({ gw }) => {
  const idle = gw.connected && !gw.busy;
  return (
    <div className="grid lg:grid-cols-2 gap-4">
      <OtaCard gw={gw} idle={idle} />
    </div>
  );
};
