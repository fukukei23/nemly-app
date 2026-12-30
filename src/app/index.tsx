import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router, useFocusEffect } from 'expo-router';

import { listSessions, type SessionRecord } from '@/lib/repository';
import { initializeSqliteRepositoryAsync } from '@/lib/sqliteRepository';
import { importAllPendingSessions } from '@/lib/sensor/importAllPending';
import { type SensorImportResult } from '@/lib/sensor/sensorImport';
import { isFinishedStatus, parseNativeStatus } from '@/lib/sensor/autoImport';
import {
  createNativeSensorSource,
  nativeAcquireLease,
  nativeGetLastSessionId,
  nativeGetPendingSessionId,
  nativeGetStatus,
  nativeStartRecording,
  nativeStopRecording,
  nativeReleaseLease,
  nativeIsImporting,
} from '@/lib/sensor/nativeSource';
import { waitForServiceStop } from '@/lib/sensor/waitForStop';
import { trackTimedOutImport } from '@/lib/sensor/importTimeoutTracker';
import {
  decidePendingImport,
  decideStart,
  decideStop,
  decideStopOutcome,
  type ImportPhase,
} from '@/lib/sensor/importGuard';
import { SessionCard } from '@/components/ui/SessionCard';
import { ResultDialog, type ResultTone } from '@/components/ui/ResultDialog';
import { confirmSwitchToManual } from '@/components/AutoTrackDialog';

/** 複数セッションの取り込み結果を 1 つのダイアログへ統合表示する（fail 最優先・imported 0 件は無表示） */
function announceImportResults(
  results: SensorImportResult[],
  safeSetDialog: (d: { title: string; message: string; tone: ResultTone }) => void,
  noun: '昼寝' | '計測',
): void {
  const fails = results.filter((r) => r.verdict === 'fail');
  if (fails.length > 0) {
    safeSetDialog({
      title: '計測の判定: fail',
      message: fails.flatMap((r) => r.reasons).join('\n'),
      tone: 'fail',
    });
    return;
  }
  const imported = results.filter((r) => r.sessionId !== null);
  if (imported.length === 0) return;
  const degraded = imported.filter((r) => r.verdict === 'degraded_pass');
  if (degraded.length > 0) {
    const reasons = degraded.flatMap((r) => r.reasons).join('\n');
    safeSetDialog({
      title: `${noun}を取り込みました（条件付き許容）`,
      message: `${imported.length}件を取り込みました（うち${degraded.length}件は条件付き許容）${reasons ? `\n${reasons}` : ''}`,
      tone: 'warn',
    });
  } else {
    safeSetDialog({
      title: `${noun}を取り込みました`,
      message: `${imported.length}件を一覧に表示しました`,
      tone: 'ok',
    });
  }
}
import { theme } from '@/constants/theme';

/** 昼寝ショートカットのタイマー（分・機能C） */
const NAP_MINUTES = [30, 60, 90] as const;

/** getStatus の mode/observer を読む（自動記録のUI状態・取得失敗時は無効扱い） */
function readAutoUiState(): { mode: string; observer: boolean } {
  try {
    const parsed = JSON.parse(nativeGetStatus()) as { mode?: string; observer?: string };
    return { mode: parsed.mode ?? 'MANUAL_OFF', observer: parsed.observer === 'true' };
  } catch {
    return { mode: 'MANUAL_OFF', observer: false };
  }
}

type ResultDialogState = {
  title: string;
  message: string;
  tone: ResultTone;
} | null;

function formatToday(): string {
  const d = new Date();
  const weekdays = ['日', '月', '火', '水', '木', '金', '土'];
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${weekdays[d.getDay()]}`;
}

/** 回収1件10秒タイムアウト（設計書 §4） */
async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  // MLR 5機統合〔GLM#2・MiniMax#2〕: timeout判定をmessage文字列一致から専用name識別へ
  //（ネイティブ層の「timeout...」起因エラーをtimeout誤認しないため）
  const timeoutErr = new Error(`timeout after ${ms}ms`);
  timeoutErr.name = 'ImportTimeoutError';
  return await Promise.race([
    p,
    new Promise<T>((_, rej) => setTimeout(() => rej(timeoutErr), ms)),
  ]);
}

export default function SessionListScreen() {
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [recording, setRecording] = useState(false);
  const [busy, setBusy] = useState(false);
  /** 設計書 §4: idle=処理なし / stopping=停止後の取り込み / recovering=起動時・復帰時の回収 */
  const [importPhase, setImportPhase] = useState<ImportPhase>('idle');
  const [dialog, setDialog] = useState<ResultDialogState>(null);
  /** 自動記録のUI状態（MONITOR時「待機中」バッジ・静観時「一時抑制中」バッジ） */
  const [autoUi, setAutoUi] = useState<{ mode: string; observer: boolean }>({
    mode: 'MANUAL_OFF',
    observer: false,
  });
  /** 自動取り込み済みのネイティブセッションID（AppState復帰時の二重取り込み防止） */
  const lastImportedRef = useRef('');
  /**
   * MLR指摘（GLM#7・GLM#2）: fire-and-forget 完了後の setState 喪失防止と二重起動ガード。
   * state は再render後しか反映されないため同時実行判定は ref を正にする。
   */
  const importPhaseRef = useRef<ImportPhase>('idle');
  const mountedRef = useRef(true);
  useEffect(() => {
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const setPhase = (p: ImportPhase) => {
    importPhaseRef.current = p;
    if (mountedRef.current) setImportPhase(p);
  };
  const safeSetDialog = (d: ResultDialogState) => {
    if (mountedRef.current) setDialog(d);
  };

  const refreshSessions = async () => {
    const rows = await listSessions();
    setSessions(rows);
    setLoaded(true);
  };

  /**
   * 機能C: ネイティブに未取り込みの finished セッションがあれば取り込む。
   * 起動時（force-stop/クラッシュ後の漏れ防止）と AppState 復帰時（タイマー自動停止後）の
   * 両方から呼ぶ（11-03 実機観察: アプリ起動時は change イベントが来ず取り込み漏れになる実測）。
   * D1 修正（2026-12-23 点検）: 旧実装は recording 中に早期 return して pending を見なかった
   * （9a 実測: 32時間 pending 残留）。recording 表示判定と pending 回収を分離し・
   * pending はステータス非依存で DB 直確認する（recording中の回収は 12-23 朝の実機実績あり）。
   */
  const syncFromNativeStatus = async (rawStatus: string) => {
    // MLR r2 MiniMax#6: 同時 callback で取り込みが並走するのを防ぐ（busy 中の復帰イベントはスキップ・
    // ガードクリア後に次のイベントで再試行される）
    if (busy || importPhaseRef.current !== 'idle') return;
    // MLR 2026-11-03 GLM#1: 呼び出し側が生の getStatus() JSON を渡すケースがあるため
    // ここで必ず正規化する（recording 検知が JSON 形式だと常に失敗する実バグ）
    const status = parseNativeStatus(rawStatus);
    if (status.startsWith('recording:')) {
      setRecording(true);
    } else if (isFinishedStatus(status)) {
      setRecording(false);
    }
    // pending は status に依存させず DB 直確認（getStatus はインメモリ静的値のため
    // プロセス再起動後の idle 戻りでは finished 残留を反映しない）
    let pending = '';
    try {
      pending = nativeGetPendingSessionId();
    } catch (e) {
      safeSetDialog({
        title: '取り込みに失敗しました',
        message: `${e instanceof Error ? e.message : String(e)}\n次回アプリ起動時に自動回収します。`,
        tone: 'fail',
      });
      return;
    }
    const decision = decidePendingImport(pending, lastImportedRef.current);
    if (decision.kind !== 'import') return;
    setPhase('recovering');
    let timedOut = false;
    // MLR 5機統合〔MiniMax critical2件・GLM#4〕: lease取得/source生成の同期throwで
    // recovering恒久化させない（throw時はlease解放+phase復帰+fail dialogで抜ける）
    let leaseToken: number;
    try {
      leaseToken = nativeAcquireLease();
    } catch (e) {
      setPhase('idle');
      safeSetDialog({
        title: '取り込みに失敗しました',
        message: `${e instanceof Error ? e.message : String(e)}\n次回アプリ起動時に自動回収します。`,
        tone: 'fail',
      });
      return;
    }
    // 設計v4: 裏の promise を先に生成し・withTimeout と tracker の両方から同じ promise を見る
    //（catch 内で新規生成すると 2 本目の import が並走する）
    let importPromise: Promise<SensorImportResult[]>;
    try {
      importPromise = importAllPendingSessions(createNativeSensorSource());
    } catch (e) {
      nativeReleaseLease(leaseToken);
      setPhase('idle');
      safeSetDialog({
        title: '取り込みに失敗しました',
        message: `${e instanceof Error ? e.message : String(e)}\n次回アプリ起動時に自動回収します。`,
        tone: 'fail',
      });
      return;
    }
    try {
      // pending が尽きるまで全量回収（12-22 Flip7 実測: 1回1本では複数 finished 残留時に取り残れが起きる）
      // 2026-12-27: 30_000 → 180_000（実機実測: 59.5kサンプルの孤立行bridge取得が30秒超で
      // 毎回タイムアウトし・後続の小さいセッションが順番待ちで starvation する実害）
      const results = await withTimeout(importPromise, 180_000);
      await refreshSessions();
      // MLR 2026-11-03 GLM#2: 取り込み成功後のみガード設定（例外時の再試行永久ブロック防止）
      lastImportedRef.current = decision.sid;
      announceImportResults(results, safeSetDialog, '昼寝');
    } catch (e) {
      // 設計v4: withTimeout は裏の import を止められないため、タイムアウトは「失敗」でなく
      // 「継続中」の警告として通知し・裏の着地を tracker で追跡する（lease/phase は保持）
      timedOut = e instanceof Error && e.name === 'ImportTimeoutError';
      if (timedOut) {
        safeSetDialog({
          title: '取り込みに時間がかかっています',
          message: '大量データのため取り込みを継続中です。完了すると自動でお知らせします。',
          tone: 'warn',
        });
        trackTimedOutImport(
          importPromise,
          180_000,
          // watchdog（追加180秒・着地なし）: 失敗確定にせず警告文言を差し替えるのみ
          //（phase/lease は最終着地まで保持・アプリ再起動で自己回復）
          () => {
            safeSetDialog({
              title: 'まだ取り込みが終わっていません',
              message:
                '処理は止まっていない可能性があります。完了したらお知らせします。取り込みが進まない場合はアプリを再起動すると次回起動時に自動で再試行されます。',
              tone: 'warn',
            });
          },
          (outcome) => {
            // 層1: 状態後処理（最優先・独立try/catchで1項目の失敗が他を妨げない）
            try {
              nativeReleaseLease(leaseToken);
            } catch {}
            try {
              setPhase('idle');
            } catch {}
            try {
              lastImportedRef.current = outcome.ok ? decision.sid : '';
            } catch {}
            // 層2: UI副作用（隔離・ここが例外を投げても状態後処理は完了済み）
            if (outcome.ok) {
              // MLR 5機統合〔GLM#1・MiniMax#4〕: アンマウント後着地のrejection消費
              void refreshSessions().catch(() => {});
              // title に「時間がかかりました」を付与して announceImportResults を再利用
              const prefixDialog = (d: { title: string; message: string; tone: ResultTone }) => {
                safeSetDialog({ ...d, title: `時間がかかりました・${d.title}` });
              };
              announceImportResults(outcome.results, prefixDialog, '昼寝');
            } else {
              safeSetDialog({
                title: '取り込みに失敗しました',
                message: `${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)}\n次回アプリ起動時に自動回収します。`,
                tone: 'fail',
              });
            }
          },
        );
      } else {
        lastImportedRef.current = '';
        safeSetDialog({
          title: '取り込みに失敗しました',
          message: `${e instanceof Error ? e.message : String(e)}\n次回アプリ起動時に自動回収します。`,
          tone: 'fail',
        });
      }
    } finally {
      // timeout 経路は lease/phase を tracker の着地点まで保持する（finally では触らない）
      if (!timedOut) {
        nativeReleaseLease(leaseToken);
        setPhase('idle');
      }
    }
  };

  useEffect(() => {
    (async () => {
      await initializeSqliteRepositoryAsync();
      await refreshSessions();
      setAutoUi(readAutoUiState());
      try {
        // 起動時取り込み: pending は syncFromNativeStatus 内で DB 直確認する
        //（getStatus はインメモリ静的値のため force-stop/クラッシュ後は idle に戻り検知できない・2026-11-03実測）
        await syncFromNativeStatus(nativeGetStatus());
      } catch (e) {
        // D3 修正（2026-12-23 点検）: 旧実装は例外を握り潰して観測手段がゼロだったため表示する
        safeSetDialog({
          title: '起動時の取り込みに失敗しました',
          message: `${e instanceof Error ? e.message : String(e)}\n次回アプリ起動時に自動回収します。`,
          tone: 'fail',
        });
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 画面復帰時（削除後の back・import 画面からの戻り等）にリストを再ロードする
  // マウント時ロードだけだと一覧が古いままになる（2026-12-06 §9検証での表示漏れ実測と同根）
  useFocusEffect(
    useCallback(() => {
      void refreshSessions();
    }, []),
  );

  // 機能C: AppState復帰時も同チェック（タイマー自動停止はJSをトリガーにしないため）
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return;
      setAutoUi(readAutoUiState());
      void syncFromNativeStatus(nativeGetStatus());
    });
    return () => sub.remove();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** ショートカット開始（minutes指定=タイマー自動停止・省略=夜寝） */
  const handleShortcutStart = (minutes?: number) => {
    if (busy || recording) return;
    // auto記録中の手動開始は確認ダイアログ経由（spec §7・順序厳守: auto終了→手動開始）
    if (readAutoUiState().mode === 'RECORDING_AUTO') {
      confirmSwitchToManual(() => {
        nativeStopRecording();
        doShortcutStart(minutes);
      });
      return;
    }
    doShortcutStart(minutes);
  };

  const doShortcutStart = (minutes?: number) => {
    // MLR r2 GLM#3: ネイティブ起動失敗（error:no_context 等）時にUIだけ計測中表示になるのを防ぐ
    const result = nativeStartRecording(minutes);
    if (result === 'error:importing') {
      // 設計書 §4: importing 中の開始は native lease ガードが拒否する
      safeSetDialog({
        title: '取り込み中です',
        message: '前回の計測を取り込み中のため開始できません。終わるまでお待ちください。',
        tone: 'warn',
      });
      return;
    }
    if (result.startsWith('error:')) {
      safeSetDialog({ title: '計測を開始できませんでした', message: result, tone: 'fail' });
      return;
    }
    setRecording(true);
  };

  /** メインボタン経由の手動開始（元 handleToggleRecording の開始分岐・夜寝=タイマーなし） */
  const startManualRecording = async () => {
    // 計測開始の可否判定（純関数層・MLR指摘の未テスト領域を検証可能にする）
    const startDecision = decideStart(busy, importPhaseRef.current, nativeIsImporting());
    if (!startDecision.allowed) return;
    setBusy(true);
    try {
      const result = nativeStartRecording();
      if (result === 'error:importing') {
        safeSetDialog({
          title: '取り込み中です',
          message: '前回の計測を取り込み中のため開始できません。終わるまでお待ちください。',
          tone: 'warn',
        });
        return;
      }
      if (result.startsWith('error:')) {
        safeSetDialog({ title: '計測を開始できませんでした', message: result, tone: 'fail' });
        return;
      }
      setRecording(true);
    } finally {
      setBusy(false);
    }
  };

  /** 停止後の取り込みを裏で走らせる（設計書 §4・fire-and-forget・UI は即復帰する） */
  const runStopImport = async (sid: string) => {
    // MLR指摘（MiniMax#11・OR1#7）: 二重起動ガード（state は非同期のため ref で判定）
    if (importPhaseRef.current !== 'idle') return;
    setPhase('stopping');
    // MLR指摘（GLM#2・MiniMax#1）: waitForServiceStop の前から lease を取得する
    //（取得までのウィンドウで start が通ると sessionId 逆転取り込みが起きる）
    const leaseToken = nativeAcquireLease();
    try {
      const ok = await waitForServiceStop(sid, () => nativeGetStatus());
      const outcome = decideStopOutcome(ok, nativeGetStatus(), sid);
      if (outcome.kind === 'failed') {
        // MLR指摘（MiniMax#10 対応）: ネイティブ側の failed:<sid> は回収対象外のため明示エラーで確定的に表示する
        safeSetDialog({
          title: '計測の取り込みに失敗しました',
          message: '停止処理でエラーが発生しました（セッションが取り込み済みになっていません）。',
          tone: 'fail',
        });
        return;
      }
      if (outcome.kind === 'timeout') {
        // GLM#5 対応を維持: タイムアウト時は recording 中系列の誤取り込みを避ける
        //（AppState 復帰時の finished 検知に取り込みを委ねる）
        safeSetDialog({
          title: '計測の停止を確認できませんでした',
          message: '少し待ってから画面を開き直してください。取り込みは自動で行われます。',
          tone: 'warn',
        });
        return;
      }
      try {
        const results = await importAllPendingSessions(createNativeSensorSource());
        await refreshSessions();
        lastImportedRef.current = sid;
        announceImportResults(results, safeSetDialog, '計測');
      } catch (e) {
        // 設計書 §4: 失敗ダイアログは fail と区別して「次回起動時に自動回収」を案内する
        safeSetDialog({
          title: '取り込みに失敗しました',
          message: `${e instanceof Error ? e.message : String(e)}\n次回アプリ起動時に自動回収します。`,
          tone: 'fail',
        });
      }
    } finally {
      // import は await 完了 or 例外済みのため解放は安全（裏継続は withTimeout 経路=recovering のみ）
      nativeReleaseLease(leaseToken);
      setPhase('idle');
    }
  };

  const handleToggleRecording = async () => {
    const stopDecision = decideStop(recording, nativeGetStatus(), nativeGetLastSessionId());
    if (stopDecision.kind === 'ignore') {
      // auto記録中の手動開始は確認ダイアログ経由（spec §7・順序厳守: auto終了→手動開始）
      if (readAutoUiState().mode === 'RECORDING_AUTO') {
        confirmSwitchToManual(() => {
          nativeStopRecording();
          void startManualRecording();
        });
        return;
      }
      await startManualRecording();
      return;
    }
    // 設計書 §4: stopRecording は importing 中でも許可（start のみ拒否）
    nativeStopRecording();
    setRecording(false);
    if (stopDecision.kind === 'stop-unknown-session') {
      // MLR指摘（MiniMax#5・OR1#5）: 対象 sid が不明なら停止のみして回収に委譲
      //（不正な sid で 15秒待つより安全）
      safeSetDialog({
        title: '計測を停止しました',
        message: '停止対象の計測IDが確認できなかったため、取り込みは次回アプリ起動時に自動回収します。',
        tone: 'warn',
      });
      return;
    }
    void runStopImport(stopDecision.sessionId);
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <View style={styles.container}>
        <Text style={styles.title}>Nemly</Text>
        <Text style={styles.today}>{formatToday()}</Text>
        {autoUi.mode === 'MONITOR' && (
          <Text style={styles.autoBadge} testID="auto-badge">
            {autoUi.observer ? '自動検知 一時抑制中' : '自動記録待機中'}
          </Text>
        )}
        {importPhase !== 'idle' && (
          <View style={styles.importingRow} testID="importing-row">
            <Text style={styles.importingText}>
              {importPhase === 'stopping' ? '取り込み中…' : '前回の計測を取り込み中'}
            </Text>
          </View>
        )}
        {loaded && sessions.length === 0 && (
          <Text style={styles.emptyText}>
            記録がありません。{'\n'}「計測を開始」でセンサー計測、{'\n'}「インポート」でCSVデータを取り込めます。
          </Text>
        )}
        <Pressable
          style={[styles.recordButton, recording && styles.recordButtonActive]}
          onPress={handleToggleRecording}
          disabled={busy}
          testID="record-toggle"
        >
          <View style={styles.recordHeader}>
            <View style={[styles.pulseDot, recording && styles.pulseDotActive]} />
            <Text style={styles.recordTitle}>
              {busy ? '処理中…' : recording ? '計測を停止' : '睡眠計測'}
            </Text>
          </View>
          <Text style={styles.recordAction}>
            {busy ? '' : recording ? '■ 停止' : '▶ 開始'}
          </Text>
          {recording && <Text style={styles.recordingHint}>画面を閉じても計測は続きます</Text>}
        </Pressable>
        {!recording && (
          <View style={styles.shortcutRow} testID="shortcut-row">
            {NAP_MINUTES.map((min) => (
              <Pressable
                key={min}
                style={styles.shortcutChip}
                onPress={() => handleShortcutStart(min)}
                disabled={busy}
                testID={`nap-${min}`}
              >
                <Text style={styles.shortcutText}>昼寝{min}分</Text>
              </Pressable>
            ))}
            <Pressable
              style={styles.shortcutChip}
              onPress={() => handleShortcutStart()}
              disabled={busy}
              testID="start-night"
            >
              <Text style={styles.shortcutText}>夜寝</Text>
            </Pressable>
          </View>
        )}
        <FlatList
          data={sessions}
          keyExtractor={(item) => String(item.id)}
          renderItem={({ item }) => (
            <SessionCard
              session={item}
              onPress={(id) => router.push(`/session/${id}`)}
            />
          )}
        />
        <View style={styles.bottomButtons}>
          <Pressable
            style={styles.importButton}
            onPress={() => router.push('/import')}
            testID="import-button"
          >
            <Text style={styles.importButtonText}>CSVインポート</Text>
          </Pressable>
          <Pressable
            style={styles.importButton}
            onPress={() => router.push('/stats')}
            testID="stats-button"
          >
            <Text style={styles.importButtonText}>統計</Text>
          </Pressable>
        </View>
        <ResultDialog
          visible={dialog !== null}
          title={dialog?.title ?? ''}
          message={dialog?.message ?? ''}
          tone={dialog?.tone ?? 'ok'}
          onClose={() => setDialog(null)}
        />
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: theme.colors.bg },
  container: { flex: 1, padding: theme.spacing.card },
  title: {
    ...theme.typography.title,
    color: theme.colors.text,
  },
  today: {
    ...theme.typography.sub,
    color: theme.colors.textSub,
    marginTop: theme.spacing.xs,
    marginBottom: theme.spacing.md,
  },
  autoBadge: {
    ...theme.typography.sub,
    color: theme.colors.textSub,
    marginBottom: theme.spacing.md,
  },
  emptyText: {
    ...theme.typography.body,
    color: theme.colors.textSub,
    textAlign: 'center',
    marginBottom: theme.spacing.md,
  },
  importingRow: {
    backgroundColor: theme.colors.surface,
    borderRadius: theme.radius.chip,
    borderWidth: 1,
    borderColor: theme.colors.accent,
    padding: theme.spacing.sm,
    marginBottom: theme.spacing.md,
  },
  importingText: {
    ...theme.typography.sub,
    color: theme.colors.accent,
    textAlign: 'center',
  },
  recordButton: {
    backgroundColor: theme.colors.surface,
    borderRadius: theme.radius.card,
    padding: theme.spacing.card,
    marginBottom: theme.spacing.md,
    borderWidth: 1,
    borderColor: theme.colors.accent,
  },
  recordButtonActive: {
    borderColor: theme.colors.accent,
    borderWidth: 2,
  },
  recordHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing.sm,
  },
  pulseDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: theme.colors.textSub,
  },
  pulseDotActive: {
    width: 12,
    height: 12,
    borderRadius: 6,
    backgroundColor: theme.colors.accent,
  },
  recordTitle: {
    ...theme.typography.section,
    color: theme.colors.text,
  },
  recordAction: {
    fontSize: 30,
    fontWeight: '700',
    color: theme.colors.accent,
    marginTop: theme.spacing.sm,
  },
  recordingHint: {
    ...theme.typography.sub,
    color: theme.colors.textSub,
    marginTop: theme.spacing.sm,
  },
  shortcutRow: {
    flexDirection: 'row',
    gap: theme.spacing.sm,
    marginBottom: theme.spacing.md,
  },
  shortcutChip: {
    flex: 1,
    backgroundColor: theme.colors.surface,
    borderRadius: theme.radius.chip,
    borderWidth: 1,
    borderColor: theme.colors.accent,
    paddingVertical: theme.spacing.sm,
    alignItems: 'center',
  },
  shortcutText: {
    ...theme.typography.sub,
    color: theme.colors.accent,
  },
  bottomButtons: {
    flexDirection: 'row',
    gap: theme.spacing.sm,
  },
  importButton: {
    flex: 1,
    backgroundColor: theme.colors.surface,
    borderRadius: theme.radius.card,
    padding: theme.spacing.card,
    borderWidth: 1,
    borderColor: theme.colors.accent,
    alignItems: 'center',
  },
  importButtonText: {
    ...theme.typography.section,
    color: theme.colors.accent,
  },
});
