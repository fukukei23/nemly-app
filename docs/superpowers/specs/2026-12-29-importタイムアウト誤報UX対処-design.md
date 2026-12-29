# 大容量importタイムアウト誤報UX対処 設計（案A・完了追跡+通知）

- 日付: 2026-12-29
- 起票: バックログ L923（type:design・83fe後続）
- 正典: `01_DECISIONS/nemly-app/2026-12-27_大規模セッションimportハンク判定完遂と実機回収実測.md`
- 承認: ふくけい（案A選択・2026-12-29・3案比較のうえ）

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
| 裏で完走 | `announceImportResults` を再利用し成功表示（titleに「時間がかかりました」を付与）+ `refreshSessions` | `idle` | 解放 |
| 裏で失敗 | 既存のfail文面（「次回アプリ起動時に自動回収します」） | `idle` | 解放 |

- `lastImportedRef` は裏完走時に `decision.sid` を設定（二重取り込みガード・裏失敗時は空のまま=次回起動で再試行）
- タイムアウト前に通常完走・通常失敗した場合は現行動作を不変（finally 経路）
- アンマウント後の着地でも lease 解放と `importPhaseRef` の idle 復帰は必ず実施（dialog/refresh は `mountedRef` ガード）

### 実装構成

- 新規モジュール `src/lib/sensor/importTimeoutTracker.ts`: `trackTimedOutImport<T>(p: Promise<T>, onSettled: (outcome: {ok: true, results: T} | {ok: false, error: unknown}) => void | Promise<void>): void` — 裏 promise の着地を単一ハンドラへ集約（`.then(onOk, onErr)` 形・二重着地なし）
- `index.tsx` 側は catch 分岐で `timedOut` 判定後に tracker を引き、lease 解放・phase 復帰・dialog 更新を onSettled 内へ移す（finally は非 timeout 経路のみ担当）

## テスト（TDD・fake timers）

`importTimeoutTracker.test.ts`:

1. タイムアウト前に完走 → tracker は関与しない（tracker単体では着地通知のみ検証）
2. タイムアウト後に完走 → `onSettled({ok:true, results})` が1回呼ばれる
3. タイムアウト後に失敗 → `onSettled({ok:false, error})` が1回呼ばれる
4. onSettled が例外を投げても unhandled rejection にならない

index.tsx の画面結合は現行テスト方針に倣いユニット対象外（実機効果は次回大容量import時に観察）。

## 非目標

- import 進捗の件数表示（案C・将来強化として必要なら別起票）
- `runStopImport` 側（stopping 経路）は `withTimeout` を使っていないため変更対象外

## 検証ゲート

jest 全緑 + `npx tsc --noEmit` + `npx expo lint`。fail条件: 大容量importで「失敗」誤報ダイアログが再発した時。
