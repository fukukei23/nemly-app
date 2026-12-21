# nemly batterystats 測定プロトコル（Phase 0⑤成果物）

- 目的: spec §3 Phase 0⑤ — `batterystats` のプロセス単位分解能の実測と、fail条件3（バッテリーゲート）で使う夜間消費測定の手順固定。
- 対象端末: Flip 7（主・One UI）/ Pixel 9a（参考・One UI非代表）
- 事前条件: 電池最適化除外の適用/非適用を記録してから開始（`dumpsys deviceidle whitelist | grep nemly`）

## 手順（1夜あたり）

1. 寝る前に測定開始時刻を記録し、統計をリセットする:

```bash
adb -s <serial> shell dumpsys batterystats --reset
adb -s <serial> shell date +%F-%H%M   # 開始時刻を記録に残す
```

2. nemlyの測定モードを開始（手動計測 or 自動記録MONITOR・Phase 0では手動1晩=⑥）。
3. 翌朝、生データを保存してから指標を抽出する（生データは端末内に残るので保存は任意だが・比較のために残す）:

```bash
adb -s <serial> shell dumpsys batterystats --charged com.anonymous.nemlyapp > /tmp/bs-<端末>-<日付>.txt
```

4. 抽出する指標（grep対象・全てuid=10XXXセクション内）:
   - `Discharge: <N> mAh`（nemly単独の消費・**プロセス単位の主指標**）
   - `Time on battery ... realtime`（夜間全体の時間・分母）
   - `Wifi/Sensor use` セクション（センサー配信の稼働実績）
   - `Wake lock` 行（FGS/START_STICKYの生存証拠）

5. 消費率の算出:

```
nemly夜間消費[%/h] = Discharge[mAh] / 5120mAh（9a実測容量・端末ごとに"Estimated battery capacity"から取る）
                    / 夜間時間[h] × 100
```

6. fail条件3の判定材料（spec §11）:
   - 本家Sleep as Androidの同夜消費を同一手順（`--reset` → 翌朝 `dumpsys batterystats --charged <本家pkg>`）で取得
   - **「nemlyが本家の1.5倍超が2晩連続」または「5%以上」でNG**

## Phase 0で確認済みの実測（2026-12-21・Pixel 9a）

- `dumpsys batterystats --charged com.anonymous.nemlyapp` は EXIT=0・21,898行の全文出力で正常パース（最終充電以降nemly未稼働のためuid=10660セクションは空=分解能の実値確認はAPK配布+1夜稼働後）
- 9aの電池容量実測: `Estimated battery capacity: 5120 mAh`（learned 5112 mAh）
- 9aは電池最適化除外 **適用済み**（`user,com.anonymous.nemlyapp,10660`）・POST_NOTIFICATIONS granted
- 分解能の要検証点（1夜後に確認）: nemly uidセクションに `Discharge`・`Sensor use`・`Wake lock` が出るか（出なければfail条件3は測定方式の再設計=Phase 0⑤のNG分岐）
