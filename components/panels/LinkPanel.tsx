import React, { useState } from 'react';
import { Gateway } from '../../hooks/useGateway';
import { useI18n } from '../../i18n';
import { asciiPreview, DownlinkResult, hexToBytes, LoraReply, NtnModule, UPLINK_MAX_PAYLOAD_BYTES } from '../../utils/ntnCodec';
import { hex4, hexDump } from '../../utils/modbusRtu';
import { fetchDownlink, sendUplink, UPLINK_ROUTE, UplinkRoute, waitUplinkResult, watchDownlink } from '../../utils/ops/link';
import { ntnAtAddrs, ntnAtPayload, ntnAtPoll, ntnAtReplyOk, ntnAtSend } from '../../utils/ops/ntnAt';
import {
  DUAL_UL_DEFAULT_BYTES,
  dualUplink,
  DualUplinkItem,
  dualUplinkLabel,
  dualUplinkPayload,
  hhmmssmmm,
} from '../../utils/ops/dualUplink';
import { NTN_AT_DEFAULT_WAIT_S } from '../../utils/registers';
import { DashboardCard } from '../DashboardCard';
import { Button, Checkbox, Field, Hint, Result, Select, TextArea, TextInput } from '../controls';
import { failure, Outcome, OutcomeView } from './outcome';

type PayloadMode = 'text' | 'hex' | 'file';

// Read-only queries that end on an OK. Not AT+CIMI: older RMM-T1 software
// sends no OK after the IMSI, so there it runs the firmware's full 30 s.
// The bare N* words are the module's own status commands and the *_TRIGGER
// words its mode switches, all sent as-is (no AT prefix). AT%XMONITOR,
// AT+CEREG? and AT+COPS? are the nRF9151's standard network-status reads;
// XMONITOR goes out as AT%%XMONITOR (the % doubled, as the module wants it).
const NTN_QUICK = [
  'AT', 'ATI', 'AT!CSQSTA=0', 'AT!CNWSTA?',
  'AT%%XMONITOR', 'AT+CEREG?', 'AT+COPS?',
  'NSTATE', 'NCHECK', 'NGNSS', 'NSIGNAL', 'NREG', 'NMO', 'NTLE', 'NCFG', 'NVER', 'NERR',
  'IDLE_TRIGGER', 'GNSS_TRIGGER', 'NTN_TRIGGER', 'TN_TRIGGER',
];

function NtnAtReplyView({ reply, data }: { reply: LoraReply; data: string }) {
  const { t } = useI18n();
  if (!reply.lengthWords) return <Result tone="warn">{t('ntnat.empty')}</Result>;
  return (
    <Result tone={ntnAtReplyOk(reply) ? 'ok' : 'warn'} mono>
      {t('ntnat.reply', { n: reply.raw.length, data })}
      {'\n'}
      {reply.text.replace(/\r\n|\r/g, '\n').trimEnd()}
    </Result>
  );
}

function DownlinkView({ d }: { d: DownlinkResult }) {
  const { t } = useI18n();
  return (
    <Result tone="ok" mono>
      {d.payload ? (
        <>
          {t('dl.decoded')} ({d.payload.length} B): {asciiPreview(d.payload)}
          {'\n'}
          {hexDump(d.payload)}
        </>
      ) : (
        t('dl.decodeFailed')
      )}
      {'\n'}
      {t('dl.stored')}: {asciiPreview(d.storedHex)}
    </Result>
  );
}

/** The AT passthrough card of one nRF9151: NTN1 at 0x9C40, NTN2 at 0x9E40 (ttool ntn-at [--module 2]). */
const NtnAtCard: React.FC<{ gw: Gateway; module: NtnModule }> = ({ gw, module }) => {
  const { t } = useI18n();
  const idle = gw.connected && !gw.busy;
  const addrs = ntnAtAddrs(module);
  const vars = {
    mod: module === 2 ? 'NTN2' : 'NTN',
    cmd: `0x${hex4(addrs.cmd)}`,
    len: `0x${hex4(addrs.len)}`,
    data: `0x${hex4(addrs.data)}`,
  };

  const [atCmd, setAtCmd] = useState('AT');
  const [atRead, setAtRead] = useState(true);
  const [atWaitS, setAtWaitS] = useState(NTN_AT_DEFAULT_WAIT_S);
  const [atCrlf, setAtCrlf] = useState(true);
  const [atReply, setAtReply] = useState<LoraReply | null>(null);
  const [atOutcome, setAtOutcome] = useState<Outcome | null>(null);

  let atCmdError: string | null = null;
  try {
    ntnAtPayload(atCmd, atCrlf);
  } catch (e) {
    atCmdError = (e as Error).message;
  }

  const doNtnAt = async () => {
    setAtReply(null);
    const r = await gw.run(`${vars.mod} ${atCmd}`, (ctx) =>
      ntnAtSend(ctx, atCmd, { read: atRead, waitS: atWaitS, crlf: atCrlf, module }),
    );
    if (!r.ok) return setAtOutcome(failure(r, t));
    if (r.value) {
      setAtOutcome(null);
      setAtReply(r.value);
    } else setAtOutcome({ tone: atRead ? 'warn' : 'info', text: t(atRead ? 'ntnat.noReply' : 'ntnat.queued', vars) });
  };

  const doNtnAtPoll = async () => {
    setAtReply(null);
    const r = await gw.run(t('ntnat.poll', vars), (ctx) => ntnAtPoll(ctx, module));
    if (!r.ok) return setAtOutcome(failure(r, t));
    setAtOutcome(null);
    setAtReply(r.value);
  };

  return (
    <DashboardCard title={t('ntnat.title', vars)} accent="cyan" className="lg:col-span-2">
      <Field label={t('ntnat.cmd')} error={atCmdError}>
        <TextInput
          value={atCmd}
          onChange={(e) => setAtCmd(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && idle && !atCmdError && !!atCmd && void doNtnAt()}
          spellCheck={false}
        />
      </Field>
      <div className="mt-2 flex flex-wrap gap-1.5 items-center">
        <span className="text-xs text-slate-500 mr-1">{t('ntnat.quick')}</span>
        {NTN_QUICK.map((q) => (
          <button key={q} onClick={() => setAtCmd(q)} className="px-2 py-0.5 rounded bg-slate-700/60 hover:bg-slate-600 text-xs font-mono text-slate-200">
            {q}
          </button>
        ))}
      </div>
      <div className="mt-3 flex flex-wrap items-end gap-4">
        <Checkbox label={t('ntnat.read')} checked={atRead} onChange={setAtRead} />
        <Field label={t('ntnat.wait')} className="w-28">
          <TextInput type="number" min={1} value={atWaitS} disabled={!atRead} onChange={(e) => setAtWaitS(Math.max(1, Number(e.target.value) || 1))} />
        </Field>
        <Checkbox label={t('ntnat.crlf')} checked={atCrlf} onChange={setAtCrlf} />
      </div>
      <div className="mt-3 flex flex-wrap gap-3">
        <Button onClick={() => void doNtnAt()} disabled={!idle || !!atCmdError || !atCmd}>
          {t('ntnat.send')}
        </Button>
        <Button variant="secondary" onClick={() => void doNtnAtPoll()} disabled={!idle}>
          {t('ntnat.poll', vars)}
        </Button>
      </div>
      <OutcomeView outcome={atOutcome} />
      {atReply && <NtnAtReplyView reply={atReply} data={vars.data} />}
      <Hint>{t(module === 2 ? 'ntnat.hint2' : 'ntnat.hint')}</Hint>
    </DashboardCard>
  );
};

type DulTarget = 'dual' | NtnModule;
/** Default label prefix per target, the plan's scenario names (3.2: D0, S1, S2). */
const DUL_PREFIX: Record<DulTarget, string> = { dual: 'W-D0', 1: 'W-S1', 2: 'W-S2' };

/**
 * One click = one 0xC550 uplink through NTN1 and one through NTN2 per round,
 * or one through a single chosen module, each starting with its own module's
 * IMSI (DUAL_UPLINK_TEST_PLAN.md 1.3 / 1.4).
 */
const DualUplinkCard: React.FC<{ gw: Gateway }> = ({ gw }) => {
  const { t } = useI18n();
  const idle = gw.connected && !gw.busy;

  const [target, setTarget] = useState<DulTarget>('dual');
  const [prefix, setPrefix] = useState(DUL_PREFIX.dual);
  const [rep, setRep] = useState(1);
  const [rounds, setRounds] = useState(1);
  const [size, setSize] = useState(DUAL_UL_DEFAULT_BYTES);
  const [deltaS, setDeltaS] = useState(0);
  const [freeWaitS, setFreeWaitS] = useState(35);
  const [imsi, setImsi] = useState<Partial<Record<NtnModule, string>>>({});
  const [items, setItems] = useState<DualUplinkItem[]>([]);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  const modules: NtnModule[] = target === 'dual' ? [1, 2] : [target];
  const sendLabel = target === 'dual' ? t('dul.send') : t('dul.sendOne', { mod: `NTN${target}` });

  const changeTarget = (next: DulTarget) => {
    // Follow the scenario name only while the prefix is still one of the defaults.
    if (Object.values(DUL_PREFIX).includes(prefix)) setPrefix(DUL_PREFIX[next]);
    setTarget(next);
  };

  let sizeError: string | null = null;
  try {
    dualUplinkPayload('0'.repeat(15), dualUplinkLabel(prefix, rep + rounds - 1, modules.length, 2), size, Date.now());
  } catch (e) {
    sizeError = (e as Error).message;
  }

  const doSend = async () => {
    setItems([]);
    setOutcome(null);
    const sent: DualUplinkItem[] = [];
    const r = await gw.run(sendLabel, (ctx) =>
      dualUplink(ctx, {
        sizeBytes: size,
        prefix,
        rep,
        rounds,
        modules,
        deltaS,
        freeWaitS,
        imsi,
        onItem: (it) => {
          sent.push(it);
          setItems([...sent]);
        },
      }),
    );
    // Next free round: one past the last round that got at least one upload out.
    if (sent.length) setRep(sent[sent.length - 1].rep + 1);
    if (!r.ok) return setOutcome(failure(r, t));
    setImsi((prev) => ({ ...prev, ...r.value.imsi }));
    setOutcome(
      r.value.routeRestored === null
        ? { tone: 'warn', text: t('dul.routeNotRestored') }
        : { tone: 'ok', text: t('dul.sent', { n: sent.length, route: r.value.routeRestored }) },
    );
  };

  const clock = (ms: number) => {
    const s = hhmmssmmm(ms);
    return `${s.slice(0, 2)}:${s.slice(2, 4)}:${s.slice(4, 6)}.${s.slice(6)}`;
  };

  return (
    <DashboardCard title={t('dul.title')} accent="amber" className="lg:col-span-2">
      <div className="flex flex-wrap items-end gap-4">
        <Field label={t('dul.target')} className="w-40">
          <Select value={String(target)} onChange={(e) => changeTarget(e.target.value === 'dual' ? 'dual' : (Number(e.target.value) as NtnModule))}>
            <option value="dual">{t('dul.target.dual')}</option>
            <option value="1">{t('dul.target.ntn1')}</option>
            <option value="2">{t('dul.target.ntn2')}</option>
          </Select>
        </Field>
        <Field label={t('dul.prefix')} className="w-32">
          <TextInput value={prefix} onChange={(e) => setPrefix(e.target.value.trim())} spellCheck={false} />
        </Field>
        <Field label={t('dul.rep')} className="w-24">
          <TextInput type="number" min={1} value={rep} onChange={(e) => setRep(Math.max(1, Number(e.target.value) || 1))} />
        </Field>
        <Field label={t('dul.rounds')} className="w-24">
          <TextInput type="number" min={1} value={rounds} onChange={(e) => setRounds(Math.max(1, Math.floor(Number(e.target.value)) || 1))} />
        </Field>
        <Field label={t('dul.size')} className="w-28">
          <TextInput type="number" min={1} max={UPLINK_MAX_PAYLOAD_BYTES} value={size} onChange={(e) => setSize(Math.max(1, Number(e.target.value) || 1))} />
        </Field>
        <Field label={t('dul.delta')} className="w-28">
          <TextInput
            type="number"
            min={0}
            step={0.5}
            value={deltaS}
            disabled={target !== 'dual'}
            onChange={(e) => setDeltaS(Math.max(0, Number(e.target.value) || 0))}
          />
        </Field>
        <Field label={t('dul.freeWait')} className="w-32">
          <TextInput type="number" min={1} value={freeWaitS} onChange={(e) => setFreeWaitS(Math.max(1, Number(e.target.value) || 1))} />
        </Field>
      </div>
      {sizeError && <div className="mt-1 text-xs text-red-400">{sizeError}</div>}
      <div className="mt-3 text-xs text-slate-400 font-mono">
        NTN1 IMSI: {imsi[1] ?? t('dul.imsiAuto')} · NTN2 IMSI: {imsi[2] ?? t('dul.imsiAuto')}
      </div>
      <div className="mt-3 flex flex-wrap gap-3">
        <Button onClick={() => void doSend()} disabled={!idle || !!sizeError || !prefix}>
          {sendLabel}
        </Button>
        <Button variant="secondary" onClick={() => setImsi({})} disabled={!imsi[1] && !imsi[2]}>
          {t('dul.reimsi')}
        </Button>
      </div>
      <OutcomeView outcome={outcome} />
      {items.length > 0 && (
        <Result tone="ok" mono>
          {items
            .map((it, i) => {
              const line = `NTN${it.module}  ${it.label}  ${it.bytes} B  ${t('dul.start')} ${clock(it.tStart)}  ${t('dul.done')} ${clock(it.tDone)}  (${it.fragments} frag)`;
              const prev = items[i - 1];
              const delta = it.module === 2 && prev?.module === 1 && prev.rep === it.rep ? `  Δ ${((it.tStart - prev.tStart) / 1000).toFixed(3)} s` : '';
              return line + delta;
            })
            .join('\n')}
        </Result>
      )}
      <Hint>{t('dul.hint')}</Hint>
    </DashboardCard>
  );
};

export const LinkPanel: React.FC<{ gw: Gateway }> = ({ gw }) => {
  const { t } = useI18n();
  const idle = gw.connected && !gw.busy;

  const [mode, setMode] = useState<PayloadMode>('text');
  const [text, setText] = useState('hello');
  const [file, setFile] = useState<Uint8Array | null>(null);
  const [raw, setRaw] = useState(false);
  const [route, setRoute] = useState<'keep' | UplinkRoute>('keep');
  const routeName = (v: number) => t(v === UPLINK_ROUTE.ntn1 ? 'ul.route.ntn1' : v === UPLINK_ROUTE.ntn2 ? 'ul.route.ntn2' : 'ul.route.auto');
  const [ulOutcome, setUlOutcome] = useState<Outcome | null>(null);

  const [waitS, setWaitS] = useState(660);
  const [resOutcome, setResOutcome] = useState<Outcome | null>(null);

  const [interval, setIntervalS] = useState(1);
  const [downlinks, setDownlinks] = useState<DownlinkResult[]>([]);
  const [dlOutcome, setDlOutcome] = useState<Outcome | null>(null);

  let payload: Uint8Array | null = null;
  let payloadError: string | null = null;
  try {
    if (mode === 'text') payload = new TextEncoder().encode(text);
    else if (mode === 'hex') payload = hexToBytes(text);
    else payload = file;
  } catch (e) {
    payloadError = (e as Error).message;
  }
  const tooLong = !!payload && payload.length > UPLINK_MAX_PAYLOAD_BYTES;

  const onFile = async (f: File | undefined) => {
    if (!f) return setFile(null);
    let bytes = new Uint8Array(await f.arrayBuffer());
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) bytes = bytes.subarray(3); // UTF-8 BOM
    setFile(bytes);
  };

  const doUplink = async () => {
    if (!payload) return;
    const r = await gw.run(t('ul.send'), (ctx) => sendUplink(ctx, payload!, raw, route === 'keep' ? null : route));
    if (!r.ok) {
      const f = failure(r, t);
      // 0x04 on the 0xC400 write: NTN2 asked for, but the build has no second module.
      if (f && route === UPLINK_ROUTE.ntn2 && /code=0x04/.test(r.error)) f.text += `\n${t('ul.route.noNtn2')}`;
      return setUlOutcome(f);
    }
    const n = r.value.fragments.length;
    setUlOutcome({
      tone: 'ok',
      text: r.value.route === null ? t('ul.sent', { n }) : `${t('ul.route.set', { route: routeName(r.value.route) })}\n${t('ul.sent', { n })}`,
    });
  };

  const doResult = async () => {
    const r = await gw.run(t('ulres.check'), (ctx) => waitUplinkResult(ctx, waitS));
    if (!r.ok) return setResOutcome(failure(r, t));
    const msg = r.value;
    setResOutcome(
      msg === null ? { tone: 'warn', text: t('ulres.none') } : { tone: /Completed/.test(msg) ? 'ok' : 'error', text: msg.trim() },
    );
  };

  const doDownlink = async () => {
    const r = await gw.run(t('dl.read'), fetchDownlink);
    if (!r.ok) return setDlOutcome(failure(r, t));
    if (!r.value.lengthWords) return setDlOutcome({ tone: 'info', text: t('dl.empty') });
    setDlOutcome(null);
    setDownlinks((prev) => [r.value, ...prev].slice(0, 20));
  };

  const doWatch = async () => {
    setDlOutcome(null);
    const r = await gw.run(t('dl.watch'), (ctx) =>
      watchDownlink(ctx, interval, (d) => setDownlinks((prev) => [d, ...prev].slice(0, 20))),
    );
    setDlOutcome(failure(r, t));
  };

  return (
    <div className="grid lg:grid-cols-2 gap-4">
      <DashboardCard title={t('ul.title')} accent="blue" className="lg:row-span-2">
        <div className="space-y-3">
          <Field label={t('ul.payload')}>
            <Select value={mode} onChange={(e) => setMode(e.target.value as PayloadMode)}>
              <option value="text">{t('ul.mode.text')}</option>
              <option value="hex">{t('ul.mode.hex')}</option>
              <option value="file">{t('ul.mode.file')}</option>
            </Select>
          </Field>
          {mode === 'file' ? (
            <input
              type="file"
              className="block w-full text-sm text-slate-300 file:mr-3 file:px-3 file:py-1.5 file:rounded-md file:border-0 file:bg-slate-700 file:text-slate-100"
              onChange={(e) => void onFile(e.target.files?.[0])}
            />
          ) : (
            <TextArea rows={5} value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} />
          )}
          <div className={`text-xs ${tooLong || payloadError ? 'text-red-400' : 'text-slate-500'}`}>
            {payloadError ?? t('ul.bytes', { n: payload?.length ?? 0 })}
          </div>
          <Field label={t('ul.route')}>
            <Select value={String(route)} onChange={(e) => setRoute(e.target.value === 'keep' ? 'keep' : (Number(e.target.value) as UplinkRoute))}>
              <option value="keep">{t('ul.route.keep')}</option>
              <option value={UPLINK_ROUTE.auto}>{t('ul.route.auto')}</option>
              <option value={UPLINK_ROUTE.ntn1}>{t('ul.route.ntn1')}</option>
              <option value={UPLINK_ROUTE.ntn2}>{t('ul.route.ntn2')}</option>
            </Select>
          </Field>
          <Checkbox label={t('ul.raw')} checked={raw} onChange={setRaw} />
          <Button onClick={() => void doUplink()} disabled={!idle || !payload || !payload.length || tooLong}>
            {t('ul.send')}
          </Button>
          <OutcomeView outcome={ulOutcome} />
          <Hint>{t('ul.hint')}</Hint>
        </div>
      </DashboardCard>

      <DashboardCard title={t('ulres.title')} accent="green">
        <div className="flex items-end gap-3">
          <Field label={t('ulres.wait')} className="w-32">
            <TextInput type="number" min={0} value={waitS} onChange={(e) => setWaitS(Math.max(0, Number(e.target.value) || 0))} />
          </Field>
          <Button onClick={() => void doResult()} disabled={!idle}>
            {t('ulres.check')}
          </Button>
        </div>
        <OutcomeView outcome={resOutcome} />
        <Hint>{t('ulres.hint')}</Hint>
      </DashboardCard>

      <DashboardCard title={t('dl.title')} accent="purple">
        <div className="flex flex-wrap items-end gap-3">
          <Button onClick={() => void doDownlink()} disabled={!idle}>
            {t('dl.read')}
          </Button>
          <Field label={t('dl.interval')} className="w-24">
            <TextInput type="number" min={1} value={interval} onChange={(e) => setIntervalS(Math.max(1, Number(e.target.value) || 1))} />
          </Field>
          <Button variant="secondary" onClick={() => void doWatch()} disabled={!idle}>
            {t('dl.watch')}
          </Button>
        </div>
        <OutcomeView outcome={dlOutcome} />
        {downlinks.map((d, i) => (
          <DownlinkView key={downlinks.length - i} d={d} />
        ))}
        <Hint>{t('dl.hint')}</Hint>
      </DashboardCard>

      <DualUplinkCard gw={gw} />
      <NtnAtCard gw={gw} module={1} />
      <NtnAtCard gw={gw} module={2} />
    </div>
  );
};
