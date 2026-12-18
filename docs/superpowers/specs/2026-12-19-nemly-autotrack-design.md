# spec: nemly 本家式自動記録機能（就寝/起床自動検知・案A常時稼働化）

> 承認済み設計のspec化。元案: `60_MLR_LOGS/2026-12-18_nemly自動記録機能設計レビュー/revised_proposal.md`（r2統合版・MLR 2ラウンド54指摘統合・ふくけい承認 2026-12-19）。
> 当初目的: 自作睡眠計測アプリnemlyに、本家Sleep as Android方式の「就寝/起床自動検知による常時運用」を追加し、「一緒に寝ている端末（Galaxy Z Flip7）では夜寝データが取れない」構造を解消する。

## 0. 背景

- 現行nemlyは手動開始/停止のみのため、寝床の主端末Flip7では夜寝データが取れない（2026-11-14以降データゼロ実測）。本家Sleep as AndroidがFlip7で常時稼働し毎晩記録している。
- 2026-12-15にnemly v5（HEAD=2646077・削除UI込み）をFlip7へ配布済み・本家と併用運用中。
- 設計判断の経緯（ふくけい回答済みQ&A）: 開始トリガ=静止+補助判定（本家寄り）/ 停止トリガ=覚醒検知OR合成（本家§3準拠）/ Flip7では本家併存継続 / 誤開始=前置静止+自動破棄 / アーキテクチャ=案A（既存サービス常時稼働化）。

## 1. スコープ

**In**: MONITOR/RECORDING 2状態化・就寝検知・自動破棄+クールダウン+静観モード・起床検知（OR合成）・autoフラグ契約・3段階移行（Phase 0〜3）・校正メトリクス+ゲート・fail条件5件・テスト。
**Out**: 昼寝の自動記録（手動開始のまま）・smart wake/アラーム・いびき録音・設定UI（時間帯等はSharedPreferencesだが専用UIは作らない）・WorkManager/AlarmManager併用（alarm再登録は沈黙fail発火時のみ・ふくけい承認済み）・照度検知。

## 2. 状態遷移モデル（NemlySensorService）

```
         ┌──────────── BOOT_COMPLETED / アプリ起動 / 通知復帰 ────────────┐
         ↓                                                              │
   [MONITOR] ──就寝検知成立──→ [RECORDING(auto)] ──起床検知(auto)──→ [MONITOR]
      │  ↑──破棄(20分完全静止・クールダウン60分)──┘                      ↑
      │  └──手動開始(確認ダイアログ)──→ [RECORDING(manual)] ──手動停止──┘
      └──サイクル上限5回──→ [MONITOR-静観]（監視継続・自動開始のみ抑制・翌睡眠帯で解除・起床動作でクールダウン即解除）
```

- **MONITOR**: センサーリスナー稼働・DB書込なし・通知「自動記録待機中」。
- **RECORDING(auto)**: 現行RECORDINGと同一の10秒窓集計+DB書込・`origin=auto`。自動停止はauto限定。
- **RECORDING(manual)**: 現行どおり（自動破棄・自動停止・静観降格の対象外）。
- 手動RECORDING中は就寝検知判定を停止（二重計測の構造的防止・fail条件1）。
- 通知の停止アクションでMONITORごと停止・アプリ起動/BOOT_COMPLETEDで復帰。

## 3. Phase移行計画（コードは全Phase実装・有効化は段階制御）

| Phase | 内容 | ゲート（事前固定） |
|---|---|---|
| **0: 技術検証** | 実装なし・検証のみ: ①FGS type要件（targetSdk・specialUse等）+Android 13+通知権限拒否時 `ForegroundServiceStartNotAllowedException` 経路確認 ②Doze中のセンサー配信・タイマー精度をFlip7で**複数晩**（exemption適用/非適用の2条件・`dumpsys deviceidle`/`dumpsys sensorservice`）③本家+nemly同時起動1晩のサンプリング到着率比較 ④exemption設定画面への遷移Intent動作確認 | **NG時分岐（事前固定）**: センサー同時NG→本家はCSVエクスポート経由の非同期突合に切替 / Doze配信NG→exemption必須化+FGS型見直し / 両方NG→案C（ポーリング型）再設計。**fail条件4: nemly到着率<本家の50%=Phase 0 fail** |
| **1: シャドウラン** | 自動判定なし・MONITORで静止パターン集計ログ（**全天帯・時間帯非依存**）のみ採取。3〜7晩・Flip7（本家併存）+Pixel 9a（単独）。通知スワイプ/kill/再起動の3事象→翌朝計測有無もここで実測 | fail条件5: 朝のMONITOR状態報告が**3日連続停止**→alarm再登録採用（ふくけい承認済み・AlarmManager単独） |
| **2: 校正運用** | 自動開始有効・シャドウランデータで閾値初版。メトリクス: ①開始時刻差 ②停止時刻差 ③セッション分割数 ④破棄回数 ⑤帯内検知成功率（本家突合） | **分割数>2/週 or 開始時刻差>30分過半 or 停止時刻差>30分過半 → 閾値再校正**。**帯内検知成功率<80% → 睡眠帯設定見直し判断**。**全ゲート2晩連続合格=校正完了・2週経過未合格=手動運用へフォールバック** |
| **3: 本格運用** | 校正完了後・通常運用 | fail条件1〜5が継続監視 |

## 4. 就寝検知（自動開始）

- 睡眠帯: **22:00〜08:00**（端末ローカル時刻・日跨ぎ対応。`failCheck.ts` の `SLEEP_WINDOW_START_HOUR/END_HOUR` と同値をKotlin側 `AutoTrackParams` にも定義・SharedPreferences `sleep_band_start/end` で上書き可）
- 条件: 睡眠帯内で **15分連続完全静止**（10秒窓で活動1回でも検知したら前置カウンタをリセット）**かつ画面OFF**（`PowerManager.isInteractive == false`）
- 開始: 既存startRecording経路でセッション開始・`origin=auto` を記録
- 手動RECORDING中: 判定自体をスキップ
- Flip7のAOD/通知点灯はPhase 1で `isInteractive` の実挙動を実測確認

## 5. 自動破棄・クールダウン・静観モード

- **自動破棄**: RECORDING(auto)開始後 **20分完全静止**（同上のリセット規則）なら破棄。samplesはDB非保存・破棄テレメトリ（静止率・活動率の系列・時刻・JSONL・**端末ローカルのみ・外部送信なし**）をログ出力後、MONITORへ復帰。
- **クールダウン**: 破棄後 **60分**は自動開始しない。明確な起床動作（高活動+画面ON継続）を検知したら即時解除。
- **サイクル上限**: 同一睡眠帯内の「自動開始→破棄」を **5回まで**。超過で**静観モード**（センサー監視継続・自動開始のみ抑制・手動開始は常に可能・通知に静観中表示）。翌睡眠帯開始でカウンタリセットにより自動解除。破棄カウンタはテレメトリログに記録（fail条件2の検知手段）。

## 6. 起床検知（自動停止・auto限定）

- 2系統OR合成（autoセッションのみ・手動セッションには適用しない）:
  - **高活動持続**: 5分窓で高活動率がしきい値超（暫定値→Phase 2校正）
  - **画面ON継続**: `isInteractive==true` が5〜10分継続（暫定値→Phase 2校正）
- 成立 → 既存stopRecording経路で終了・MONITORへ復帰
- 照度検知はscope外・**Phase 2で起床検知遅延>30分が過半なら照度代替（内画面照度・窓短縮）を再検討**

## 7. 手動/自動の相互契約

| 状況 | 動作 |
|---|---|
| 手動RECORDING中に就寝検知条件成立 | 判定スキップ（何もしない） |
| RECORDING(auto)中に手動開始tap | **確認ダイアログ→autoセッション終了（origin=autoのまま保存）→手動セッション開始** |
| 静観モード中に手動開始tap | 通常どおり手動RECORDING開始（静観は自動開始のみ抑制） |
| 自動停止後 | その睡眠帯のカウンタは保持・MONITORへ復帰 |

## 8. データ契約

- **origin フラグ**: TS側 `sleep_sessions` に `origin TEXT NOT NULL DEFAULT 'manual'` を追加する **v6マイグレーション**（checksum契約は `01_DECISIONS/nemly-app/2026-12-06_§9実機検証でchecksum不一致欠陥発見と修復方針MLR.md` のA案方式に従う・ALTER TABLE ADD COLUMN型）。Kotlin側 `native_sessions` は `origin TEXT` 列追加（onCreate DDL更新+onUpgradeにALTER+Kotlin DBバージョンbump・現状onUpgrade空実装のため初実装）。
- **破棄テレメトリ**: `files/autoTrackTelemetry.jsonl`（1行1イベント: `{ts, type: "discard"|"cycle"|"monitor_off", stationary_rate_series, activity_rate_series}`・ローテーションは容量上限5MB）。
- **SharedPreferences**: `sleep_band_start(22)`, `sleep_band_end(8)`, `auto_track_enabled(1)`, 校正閾値群（§10）。

## 9. 通知・サービス再開・exemption

- 通知チャンネルは既存 `nemly_recording` を再利用・MONITOR時は「自動記録待機中」・静観時は「自動検知 一時抑制中」。
- **Battery optimization exemption**: 初回起動時にGalaxy電池設定への遷移Intent+現在状態確認（未除外なら警告表示）。
- 通知スワイプでFGSが停止するかは端末差があるためPhase 1で実測。kill/再起動/スワイプの3事象をテストケース化。
- **沈黙fail（fail条件5）発火時のみ**: AlarmManager再登録を実装（WorkManager併用はしない）。

## 10. パラメータ一覧（全て校正対象・`AutoTrackParams`定数集約クラス+SharedPreferences）

| パラメータ | 初期暫定値 | 校正元データ |
|---|---|---|
| 睡眠帯 | 22:00-08:00 | 帯内検知成功率（メトリクス⑤） |
| 前置静止 | 15分 | Phase 1 静止パターンログ+開始時刻差 |
| 破棄判定 | 20分完全静止 | 破棄テレメトリ |
| クールダウン | 60分 | 破棄サイクル頻度 |
| サイクル上限 | 5回 | 静観モード到達頻度 |
| 高活動率しきい値 | 未設定（Phase 1データから初版） | 起床検知遅延・分割数 |
| 画面ON継続 | 5-10分 | 停止時刻差 |

## 11. fail条件（事前固定・5件）

1. **二重計測**が起きた時（手動中判定停止+auto中確認切替の両方向契約・unit test契約化で構造的防止）
2. **机置き誤発火で無効セッション連発**（検知手段=破棄カウンタログ・静観モード降格で被害抑止）
3. **バッテリー**: `batterystats --reset` → 翌朝 `dumpsys batterystats` のnemlyプロセス消費を **3晩以上の中央値**で判定し **<3%**（充電器外・本家併存条件・測定プロトコル固定・閾値根拠はPhase 0で本家1晩消費と比較して記録・ふくけい環境のWi-Fi adbで実施）
4. **本家併存1晩でnemlyサンプリング到着率が本家の50%未満**（Phase 0 fail）
5. **朝のMONITOR状態報告が3日連続で停止状態**（沈黙fail → alarm再登録採用・承認済み）

## 12. テスト方針

- **Kotlin unit test**（新規 `AutoTrackControllerTest`）: 就寝判定（時間帯境界23:59→00:00・前置静止リセット）・20分破棄+クールダウン解除・サイクル上限→静観モード降格/翌帯解除・手動開始確認切替・auto中manual要求・手動中判定スキップ・沈黙カウンタ
- **TS**: v6マイグレーション（checksum整合・既存DB適用・bootstrap）・origin契約・既存jest103+回帰維持
- **実機（Phase 0/1）**: Doze複数晩・同時リスナー1晩・スワイプ/kill/再起動3事象→翌朝計測有無・exemption遷移Intent
- 実装完了判定はコード+テスト緑に加え**Phase移行の実機ゲート合格**を含む（コード緑のみで「自動記録できる」完了とはしない）

## 13. 実装上の注意

- `cmd overlay`等の端末操作と同様、実機検証はXperia/Flip7/9aの役割分担に従う（主端末Flip7・補助9a・Xperiaはformula-pad用のため本機能の実機検証には使用しない）
- v5配布済み端末へのAPK更新は `01_DECISIONS/nemly-app/2026-12-15_Flip7へのv5配布と署名不一致データリセット事故の復元.md` の配布チェックリスト（配布前run-as DB回収+md5記録）に従う
- センサー同時リスナー等のunverified前提はPhase 0合格まで設計確定としない（NG時分岐は§3に事前固定済み）

## 14. 関連正典

- 設計審議正典: `obsidian-ssot/60_MLR_LOGS/2026-12-18_nemly自動記録機能設計レビュー/`（review_log.md r1+r2・revised_proposal.md r2統合版）
- 本家仕様メモ: `obsidian-ssot/30_RESEARCH/アプリ解析/2026-10-24_Sleep-as-Android仕様メモ_睡眠スコアと起床判定.md`（§3覚醒検知OR合成・§5 smart wake）
- 起票行: obsidian-ssot バックログ L320
