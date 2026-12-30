# 大容量importタイムアウト誤報UX対処 設計（案A・完了追跡+通知）v4

- 日付: 2026-12-29（v2: 12-30 MLR r1統合・v3: 12-30 r2統合〔watchdog意味論修正〕・v4: 12-30 r3統合〔契約明記レベル・構造反転なし〕）
- 起票: バックログ L923（type:design・83fe後続）
- 正典: `01_DECISIONS/nemly-app/2026-12-27_大規模セッションimportハンク判定完遂と実機回収実測.md`
- 承認: ふくけい（案A選択・2026-12-29・3案比較のうえ）
- MLR: `obsidian-ssot/60_MLR_LOGS/2026-12-30_nemlyタイムアウト誤報UX対処設計レビュー/`〔r1: 2機29指摘・r2: 3機49指摘〔critical4件watchdog収束〕・r3: 5機57指摘〔新規criticalなし・契約明記レベルに収束〕〕

## 問題（現状の誤報と構造的欠陥）

`src/app/index.tsx` の `syncFromNativeStatus` では import を `withTimeout(180_000)` で race している。

1. **誤報**: タイムアウト時「取り込みに失敗しました／次回アプリ起動時に自動回収します」fail ダイアログを出すが、`withTimeout` は裏の import を止めないため裏で完走し実状態と表示が乖離する（12-27 実測・59.5k サンプルは完走済み）
2. **並走競合（本次点検で確認の潜在欠陥）**: タイムアウト後に `setPhase('idle')` へ復帰するため、裏の import が継続中でも次の AppState 復帰イベントで**2本目の `importAllPendingSessions` が並走しうる**（lease は30秒自然期限のみが防壁）

## 方針（案A）

タイムアウト後も裏の promise を追跡し、完走時に成功通知へ差し替える。phase と lease を裏の import が落ち着くまで保持して並走を構造的に防止する。

### 動作仕様

| 局面 | UI | phase | lease |
|---|---|---|---|
| タイムアウト時点 | warn「取り込みに時間がかかっています／大量データのため取り込みを継続中です。完了すると自動でお知らせします。」 | `recovering` 維持 | 保持 |
| watchdog到達〔追加180秒・着地なし・v3改訂〕 | warn文言差し替え「まだ取り込みが終わっていません。処理は止まっていない可能性があります。完了したらお知らせします。取り込みが進まない場合はアプリを再起動すると次回起動時に自動で再試行されます。」〔**失敗確定にしない**・復旧導線を文言に併記〔r3指摘〕・**watchdogは1回のみ**〕 | `recovering` 維持 | 保持 |
| 裏で完走〔watchdog後も含む〕 | `announceImportResults` を再利用し成功表示（titleに「時間がかかりました」を付与）+ `refreshSessions` | `idle` | 解放 |
| 裏で失敗 | 既存のfail文面（「次回アプリ起動時に自動回収します」） | `idle` | 解放 |

- `lastImportedRef` は裏完走時に `decision.sid` を設定（二重取り込みガード・裏失敗時は空のまま=次回起動で再試行）
- タイムアウト前に通常完走・通常失敗した場合は現行動作を不変（finally 経路）
- アンマウント後の着地でも lease 解放と `importPhaseRef` の idle 復帰は必ず実施（dialog/refresh は `mountedRef` ガード）

### 実装構成

- 新規モジュール `src/lib/sensor/importTimeoutTracker.ts`: `trackTimedOutImport<T>(p: Promise<T>, timeoutMs: number, onWatchdog: () => void, onSettled: (outcome: {ok: true, results: T} | {ok: false, error: unknown}) => void): void` — 裏 promise の着地を単一ハンドラへ集約（`.then(onOk, onErr)` 形・二重着地なし）+ **watchdogは打ち切りではなく警告文言の差し替え**〔v3・r2 3機一致指摘の修正〕
- **watchdog意味論〔v3核心・r2修正〕**: watchdog到達〔追加180秒・着地なし〕時も**裏のimportは停止していない**ため、①失敗確定にしない②lease解放しない③phase idleに戻さない — の3点がr1の「withTimeoutは裏を止めない」前提と自己矛盾しない唯一の設計。watchdogは onWatchdog を1回呼ぶだけ〔UIのwarn文言を「継続中」の強調版へ差し替え〕・trackerはその後も着地を待ち続け・最終着地で onSettled を1回呼ぶ。watchdog後に着地した場合も成功/失敗の通知は欠かさない
- **onSettled契約〔MLR改訂1〕**: onSettledは着地直後に**同期的に**実行され・その内部は2層に分離する:
  1. 〔状態後処理・最優先・例外でも必ず実行〕lease解放・`importPhaseRef` idle復帰・`lastImportedRef`設定（成功時decision.sid）— lease解放とphase復帰は同一同期ブロック内で実施（JSシングルスレッドで競合窓なし）
  2. 〔UI副作用・隔離〕dialog表示・`refreshSessions`（listSessionsのみなのでmountedRefガード**なし**で実行・dialogのみガード）— ここが例外を投げても状態後処理は完了済みでrecovering恒久化は構造的に不可能
  - trackerはonSettledの例外（同期throw/async reject双方）を握り・unhandled rejectionにしない〔実装契約: onSettledは `Promise.resolve().then(() => onSettled(outcome)).catch(() => {})` 形で正規化・onWatchdogも同様にsafe invoke〔r3指摘〕・**状態後処理の各項目〔lease解放/phase復帰/lastImportedRef〕は独立try/catchで1項目の失敗が他項目を妨げない**〕
  - tracker内部タイマーは着地時にclearTimeout〔リーク防止・r3指摘〕
- **並走防止の防壁構造〔v4明記・r3 GLM/OR2指摘〕**: native leaseの自然期限は30秒のため・watchdog到達後の「lease保持」はJS側の認識管理に留まる。**並走防止の主防壁はphase guard（メモリ内・アプリ再起動で消失・再起動後は既存の起動時回収が単一経路で再開）**であり・leaseは着地まで30秒以内の窓の補助と位置づける
- `index.tsx` 側は catch 分岐で `timedOut` 判定後に tracker を引き、後処理を onSettled 内へ移す（finally は非 timeout 経路のみ担当）
- プロセスkill時〔MLR改訂4〕: recovering（メモリ内）も裏import（JSスレッド）も同時に消滅するため並走は発生しない・ネイティブpendingは残留し既存の次回起動回収経路が機能する（現行と同等）
- recovering保持による計測開始遅延〔MLR改訂3〕は意図的なトレードオフ（誤報ダイアログより安全側）・**v3注記**: 裏importが永久hangした場合もrecoveringを保持し続ける（このプロセスでは計測開始不可）が・phaseはメモリ内のため**アプリ再起動で消え既存の次回起動回収で自己回復する**〔12-27実測でnative hangは未観測・受容リスクとして明記〕

## テスト（TDD・fake timers）

`importTimeoutTracker.test.ts`:

1. タイムアウト前に完走 → tracker は関与しない（tracker単体では着地通知のみ検証）
2. タイムアウト後に完走 → `onSettled({ok:true, results})` が1回呼ばれる
3. タイムアウト後に失敗 → `onSettled({ok:false, error})` が1回呼ばれる
4. onSettled が例外を投げても unhandled rejection にならない〔同期throw/async rejectの両ケース〕
5. watchdog到達〔追加180秒経過・着地なし〕→ `onWatchdog` が1回呼ばれ・**その後の最終着地で `onSettled` が1回呼ばれる**〔成功/失敗どちらも〕
6. watchdog前に着地した場合は `onWatchdog` は呼ばれない
7. `onWatchdog` が例外を投げても最終着地で `onSettled` が必ず呼ばれる〔r3指摘〕

index.tsx の画面結合は現行テスト方針に倣いユニット対象外。

## 実機観察項目〔MLR・MM#18部分採用・次回大容量import時〕

- 誤報ダイアログ非発生・recovering残留時間・成功通知の表示確認・watchdog到達時の文言差し替え確認

## 非目標

- import 進捗の件数表示（案C・将来強化として必要なら別起票）
- `runStopImport` 側（stopping 経路）は `withTimeout` を使っていない〔await完走 or 例外=文面が真実・誤報構造なし〕ため変更対象外
- native lease TTL（30秒）の変更〔並走防止はphase guardを主防壁とする設計・上記明記のとおり〕

## 検証ゲート

jest 全緑 + `npx tsc --noEmit` + `npx expo lint`。fail条件〔r3で拡張〕:
1. 大容量importで「失敗」誤報ダイアログが再発した時
2. recovering恒久化で計測開始不能が継続し・アプリ再起動でも回復しない時
3. 同一pendingの二重importが観測された時
