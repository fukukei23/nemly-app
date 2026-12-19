# nemly 本家式自動記録機能 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** nemlyに就寝/起床自動検知（案A・MONITOR/RECORDING 2状態+静観モード）を実装し・spec（`docs/superpowers/specs/2026-12-19-nemly-autotrack-design.md` r4版）のPhase 1シャドウラン開始可能な状態までコードを完成させる。

**Architecture:** 既存 `NemlySensorService` をMONITOR/RECORDINGの2状態に拡張。判定ロジックはAndroid非依存の純粋Kotlinクラス（`AutoTrackController`）に分離しJVM unit testで契約化。DBはTS側v6マイグレーション（`sleep_sessions.origin`）+ Kotlin側 `native_sessions.origin` 列追加（onUpgrade初実装）。

**Tech Stack:** Kotlin（JUnit4・Robolectric不使用）/ Expo TypeScript（jest・migrationRunner）/ Gradle（`ANDROID_HOME=/home/yn4416/android-sdk`）

**実行環境の注意:**
- Gradle実行時は `export ANDROID_HOME=/home/yn4416/android-sdk` を必ず付ける
- Kotlin unit test: `cd ~/projects/nemly-app/modules/nemly-sensor/android && ./gradlew testReleaseUnitTest --tests "expo.nemlysensor.<TestName>"` （実行ビット付与済み前提・無ければ `bash gradlew`）
- TS test: `cd ~/projects/nemly-app && npx jest <path> -t` 
- このplanは**コード実装まで**。実機Phase移行（spec §3 Phase 0〜3）は実装完了後の運用であり本planに含まない

---

### Task 1: SleepBand判定（純粋Kotlin・日跨ぎ）

**Files:**
- Create: `modules/nemly-sensor/android/src/main/java/expo/nemlysensor/SleepBand.kt`
- Test: `modules/nemly-sensor/android/src/test/java/expo/nemlysensor/SleepBandTest.kt`

- [ ] **Step 1: 失敗テストを書く**

```kotlin
package expo.nemlysensor

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Calendar
import java.util.TimeZone

class SleepBandTest {
  private fun calAt(hour: Int, minute: Int = 0): Long {
    val c = Calendar.getInstance(TimeZone.getTimeZone("Asia/Tokyo"))
    c.set(2026, Calendar.DECEMBER, 20, hour, minute, 0)
    c.set(Calendar.MILLISECOND, 0)
    return c.timeInMillis
  }

  @Test fun `22時は睡眠帯内`() { assertTrue(SleepBand.isInSleepWindow(calAt(22), 22, 8)) }
  @Test fun `23時59分は睡眠帯内`() { assertTrue(SleepBand.isInSleepWindow(calAt(23, 59), 22, 8)) }
  @Test fun `0時は睡眠帯内`() { assertTrue(SleepBand.isInSleepWindow(calAt(0), 22, 8)) }
  @Test fun `7時59分は睡眠帯内`() { assertTrue(SleepBand.isInSleepWindow(calAt(7, 59), 22, 8)) }
  @Test fun `8時は帯外`() { assertFalse(SleepBand.isInSleepWindow(calAt(8), 22, 8)) }
  @Test fun `21時59分は帯外`() { assertFalse(SleepBand.isInSleepWindow(calAt(21, 59), 22, 8)) }
  @Test fun `昼12時は帯外`() { assertFalse(SleepBand.isInSleepWindow(calAt(12), 22, 8)) }
}
```

- [ ] **Step 2: テストが失敗することを確認**

Run: `export ANDROID_HOME=/home/yn4416/android-sdk && cd modules/nemly-sensor/android && ./gradlew testReleaseUnitTest --tests "expo.nemlysensor.SleepBandTest"`
Expected: FAIL（`SleepBand` unresolved reference）

- [ ] **Step 3: 最小実装**

```kotlin
package expo.nemlysensor

import java.util.Calendar

/** 睡眠帯判定（spec §4・failCheck.ts SLEEP_WINDOW_* と同一定義・日跨ぎ対応） */
object SleepBand {
  fun hourOf(epochMs: Long): Int {
    val c = Calendar.getInstance()
    c.timeInMillis = epochMs
    return c.get(Calendar.HOUR_OF_DAY)
  }

  /** startHour=22・endHour=8 の帯内なら true（startHour >= endHour の日跨ぎ構成を想定） */
  fun isInSleepWindow(epochMs: Long, startHour: Int, endHour: Int): Boolean {
    val h = hourOf(epochMs)
    return if (startHour >= endHour) h >= startHour || h < endHour else h in startHour until endHour
  }
}
```

- [ ] **Step 4: テストが通ることを確認**

Run: `export ANDROID_HOME=/home/yn4416/android-sdk && cd modules/nemly-sensor/android && ./gradlew testReleaseUnitTest --tests "expo.nemlysensor.SleepBandTest"`
Expected: PASS（7 tests）

- [ ] **Step 5: Commit**

```bash
cd ~/projects/nemly-app && git add modules/nemly-sensor/android/src/main/java/expo/nemlysensor/SleepBand.kt modules/nemly-sensor/android/src/test/java/expo/nemlysensor/SleepBandTest.kt
git commit -m "feat(autotrack): SleepBand判定（日跨ぎ睡眠帯・JVM test 7件）"
```

---

### Task 2: AutoTrackParams（校正対象パラメータの集約）

**Files:**
- Create: `modules/nemly-sensor/android/src/main/java/expo/nemlysensor/AutoTrackParams.kt`
- Test: `modules/nemly-sensor/android/src/test/java/expo/nemlysensor/AutoTrackParamsTest.kt`

- [ ] **Step 1: 失敗テストを書く**

```kotlin
package expo.nemlysensor

import org.junit.Assert.assertEquals
import org.junit.Test

class AutoTrackParamsTest {
  private class FakeStore(var map: Map<String, Int>) : AutoTrackParams.Store {
    override fun getInt(key: String, def: Int): Int = map[key] ?: def
  }

  @Test fun `デフォルト値はspec §10どおり`() {
    val p = AutoTrackParams.load(AutoTrackParams.Store { _, def -> def })
    assertEquals(22, p.bandStartHour)
    assertEquals(8, p.bandEndHour)
    assertEquals(15, p.preStillMinutes)
    assertEquals(20, p.discardMinutes)
    assertEquals(30, p.cooldownMinutes)
    assertEquals(5, p.cycleLimit)
    assertEquals(45, p.reviveStillMinutes)
  }

  @Test fun `SharedPreferences由来の値で上書きされる`() {
    val p = AutoTrackParams.load(FakeStore(mapOf("sleep_band_start" to 23, "pre_still_minutes" to 10)))
    assertEquals(23, p.bandStartHour)
    assertEquals(10, p.preStillMinutes)
    assertEquals(20, p.discardMinutes) // 未設定キーはデフォルト維持
  }
}
```

- [ ] **Step 2: テストが失敗することを確認**

Run: `export ANDROID_HOME=/home/yn4416/android-sdk && cd modules/nemly-sensor/android && ./gradlew testReleaseUnitTest --tests "expo.nemlysensor.AutoTrackParamsTest"`
Expected: FAIL（`AutoTrackParams` unresolved）

- [ ] **Step 3: 最小実装**

```kotlin
package expo.nemlysensor

/**
 * 自動記録パラメータ（spec §10・全て校正対象・SharedPreferences上書き可）
 * 高活動率しきい値は HIGH_ACTIVITY_RATE_THRESHOLD（本家§3準拠の暫定初期値）として固定・
 * Phase 2校正で SharedPreferences high_activity_threshold 経由で上書きする
 */
data class AutoTrackParams(
  val bandStartHour: Int,
  val bandEndHour: Int,
  val preStillMinutes: Int,
  val discardMinutes: Int,
  val cooldownMinutes: Int,
  val cycleLimit: Int,
  val reviveStillMinutes: Int,
  val highActivityRateThreshold: Double,
  val screenOnWakeMinutes: Int,
) {
  interface Store { fun getInt(key: String, def: Int): Int }

  companion object {
    const val HIGH_ACTIVITY_RATE_THRESHOLD_DEFAULT = 0.9 // 5分窓の高活動率 90%（暫定・Phase 2校正）
    const val SCREEN_ON_WAKE_MINUTES_DEFAULT = 8         // 画面ON継続 5-10分の中央値（暫定）

    fun load(store: Store): AutoTrackParams = AutoTrackParams(
      bandStartHour = store.getInt("sleep_band_start", 22),
      bandEndHour = store.getInt("sleep_band_end", 8),
      preStillMinutes = store.getInt("pre_still_minutes", 15),
      discardMinutes = store.getInt("discard_minutes", 20),
      cooldownMinutes = store.getInt("cooldown_minutes", 30),
      cycleLimit = store.getInt("cycle_limit", 5),
      reviveStillMinutes = store.getInt("revive_still_minutes", 45),
      highActivityRateThreshold = Double.fromBits(store.getInt("high_activity_threshold_bits", HIGH_ACTIVITY_RATE_THRESHOLD_DEFAULT.toRawBits())),
      screenOnWakeMinutes = store.getInt("screen_on_wake_minutes", SCREEN_ON_WAKE_MINUTES_DEFAULT),
    )
  }
}
```

- [ ] **Step 4: テストが通ることを確認**

Run: `export ANDROID_HOME=/home/yn4416/android-sdk && cd modules/nemly-sensor/android && ./gradlew testReleaseUnitTest --tests "expo.nemlysensor.AutoTrackParamsTest"`
Expected: PASS（2 tests）

- [ ] **Step 5: Commit**

```bash
cd ~/projects/nemly-app && git add modules/nemly-sensor/android/src/main/java/expo/nemlysensor/AutoTrackParams.kt modules/nemly-sensor/android/src/test/java/expo/nemlysensor/AutoTrackParamsTest.kt
git commit -m "feat(autotrack): AutoTrackParams（校正対象パラメータ集約・SharedPreferences上書き）"
```

---

### Task 3: AutoTrackController — 就寝判定（前置静止・画面OFF）

**Files:**
- Create: `modules/nemly-sensor/android/src/main/java/expo/nemlysensor/AutoTrackController.kt`
- Test: `modules/nemly-sensor/android/src/test/java/expo/nemlysensor/AutoTrackControllerTest.kt`

設計: 入力=10秒窓ごとの静止フラグ+時刻+画面状態、出力=`Decision`（NONE/START/DISCARD/STOP/ENTER_OBSERVER/EXIT_OBSERVER/REVIVE）。Android非依存で Service から駆動される。

- [ ] **Step 1: 失敗テストを書く（就寝判定の核）**

```kotlin
package expo.nemlysensor

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class AutoTrackControllerTest {
  /** 10秒窓の起点を 2026-12-20 23:00 JST に置く（睡眠帯内） */
  private val t0 = SleepBandTestEpoch.at(23, 0)
  private fun params() = AutoTrackParams(22, 8, 15, 20, 30, 5, 45, 0.9, 8)

  /** preStillMinutes 分の静止窓を作る（完全静止・画面OFF） */
  private fun stillWindows(minutes: Int): List<WindowInput> =
    (0 until minutes * 6).map { WindowInput(tsMs = t0 + it * 10_000L, isStill = true, screenOn = false) }

  @Test fun `15分完全静止+画面OFFで開始判定`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    var d = Decision.NONE
    for (w in stillWindows(15)) d = c.onWindow(w)
    assertEquals(Decision.START, d)
  }

  @Test fun `14分では開始しない`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    var d = Decision.NONE
    for (w in stillWindows(14)) d = c.onWindow(w)
    assertEquals(Decision.NONE, d)
  }

  @Test fun `活動1回で前置カウンタがリセットされる`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    var d = Decision.NONE
    for (w in stillWindows(10)) d = c.onWindow(w)
    d = c.onWindow(WindowInput(tsMs = t0 + 600_000L, isStill = false, screenOn = false)) // 活動
    for (w in stillWindows(5)) d = c.onWindow(w) // さらに5分静止（累積10分+リセット後5分=5分）
    assertEquals(Decision.NONE, d) // リセット後5分では不発
  }

  @Test fun `画面ON中は開始しない`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    var d = Decision.NONE
    (0 until 90).map { WindowInput(tsMs = t0 + it * 10_000L, isStill = true, screenOn = true) }.forEach { d = c.onWindow(it) }
    assertEquals(Decision.NONE, d)
  }

  @Test fun `睡眠帯外では開始しない`() {
    val tDay = SleepBandTestEpoch.at(12, 0)
    val c = AutoTrackController(params(), nowMs = { tDay })
    var d = Decision.NONE
    stillWindows(15).map { it.copy(tsMs = tDay + (it.tsMs - t0)) }.forEach { d = c.onWindow(it) }
    assertEquals(Decision.NONE, d)
  }

  @Test fun `手動記録中は判定スキップ`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    c.setManualRecording(true)
    var d = Decision.NONE
    stillWindows(15).forEach { d = c.onWindow(it) }
    assertEquals(Decision.NONE, d)
  }
}

/** テスト用のエポック生成（SleepBandTest と同じ構成・重複を避けるため別オブジェクトに） */
object SleepBandTestEpoch {
  fun at(hour: Int, minute: Int = 0): Long {
    val c = java.util.Calendar.getInstance(java.util.TimeZone.getTimeZone("Asia/Tokyo"))
    c.set(2026, java.util.Calendar.DECEMBER, 20, hour, minute, 0)
    c.set(java.util.Calendar.MILLISECOND, 0)
    return c.timeInMillis
  }
}
```

- [ ] **Step 2: テストが失敗することを確認**

Run: `export ANDROID_HOME=/home/yn4416/android-sdk && cd modules/nemly-sensor/android && ./gradlew testReleaseUnitTest --tests "expo.nemlysensor.AutoTrackControllerTest"`
Expected: FAIL（`AutoTrackController`/`WindowInput`/`Decision` unresolved）

- [ ] **Step 3: 最小実装（就寝判定のみ・後続タスクで拡張）**

```kotlin
package expo.nemlysensor

/** 10秒窓1個分の入力（Service の WindowAggregator 結果から組み立てる） */
data class WindowInput(val tsMs: Long, val isStill: Boolean, val screenOn: Boolean)

enum class Decision { NONE, START, DISCARD, STOP, ENTER_OBSERVER, EXIT_OBSERVER, REVIVE }

/**
 * 自動記録判定の純粋状態機械（spec §2/§4/§5・Android非依存）
 * Service が onWindow() に 10秒窓を流し・返る Decision で ForegroundService を操作する
 */
class AutoTrackController(
  private val params: AutoTrackParams,
  private val nowMs: () -> Long,
) {
  // 就寝検知（前置静止）
  private var preStillCount = 0
  private val preStillNeed = params.preStillMinutes * 6 // 10秒窓換算

  // 手動記録フラグ（Service が start/stop に合わせて setManualRecording を呼ぶ）
  private var manualRecording = false

  fun setManualRecording(v: Boolean) { manualRecording = v }

  fun onWindow(w: WindowInput): Decision {
    if (manualRecording) return Decision.NONE
    if (!SleepBand.isInSleepWindow(w.tsMs, params.bandStartHour, params.bandEndHour)) {
      preStillCount = 0
      return Decision.NONE
    }
    if (w.isStill && !w.screenOn) {
      preStillCount++
      if (preStillCount >= preStillNeed) {
        preStillCount = 0
        return Decision.START
      }
    } else {
      preStillCount = 0 // 完全静止のリセット規則（活動1回 or 画面ON）
    }
    return Decision.NONE
  }
}
```

- [ ] **Step 4: テストが通ることを確認**

Run: `export ANDROID_HOME=/home/yn4416/android-sdk && cd modules/nemly-sensor/android && ./gradlew testReleaseUnitTest --tests "expo.nemlysensor.AutoTrackControllerTest"`
Expected: PASS（6 tests）

- [ ] **Step 5: Commit**

```bash
cd ~/projects/nemly-app && git add modules/nemly-sensor/android/src/main/java/expo/nemlysensor/AutoTrackController.kt modules/nemly-sensor/android/src/test/java/expo/nemlysensor/AutoTrackControllerTest.kt
git commit -m "feat(autotrack): 就寝判定の純粋状態機械（前置静止15分・完全静止リセット規則・test 6件）"
```

---

### Task 4: AutoTrackController — 破棄・クールダウン・サイクル上限・静観モード

**Files:**
- Modify: `modules/nemly-sensor/android/src/main/java/expo/nemlysensor/AutoTrackController.kt`
- Test: `modules/nemly-sensor/android/src/test/java/expo/nemlysensor/AutoTrackControllerTest.kt`（追記）

- [ ] **Step 1: 失敗テストを追記する**

```kotlin
  // ---- Task 4: 破棄・クールダウン・上限・静観 ----
  @Test fun `自動開始後20分完全静止で破棄判定`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    stillWindows(15).forEach { c.onWindow(it) } // START
    c.notifyAutoStarted(t0 + 900_000L)
    var d = Decision.NONE
    (0 until 120).map { WindowInput(t0 + 900_000L + it * 10_000L, true, false) }.forEach { d = c.onWindow(it) }
    assertEquals(Decision.DISCARD, d)
  }

  @Test fun `破棄後はクールダウン30分・起床動作で即解除`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    stillWindows(15).forEach { c.onWindow(it) }
    c.notifyAutoStarted(t0 + 900_000L)
    (0 until 120).map { WindowInput(t0 + 900_000L + it * 10_000L, true, false) }.forEach { c.onWindow(it) } // DISCARD
    // クールダウン中: 静止が続いても再開しない
    var d = Decision.NONE
    (0 until 90).map { WindowInput(t0 + 2_100_000L + it * 10_000L, true, false) }.forEach { d = c.onWindow(it) }
    assertEquals(Decision.NONE, d)
    // 起床動作（活動+画面ON）で即解除
    d = c.onWindow(WindowInput(t0 + 3_000_000L, isStill = false, screenOn = true))
    assertEquals(Decision.NONE, d) // 解除自体はNONE・内部状態が変わる
    d = Decision.NONE
    (0 until 90).map { WindowInput(t0 + 3_100_000L + it * 10_000L, true, false) }.forEach { d = c.onWindow(it) }
    assertEquals(Decision.START, d) // 解除後は15分静止で再開
  }

  @Test fun `サイクル上限5回で静観モード入り・45分静止で1回限り復活`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    var last = Decision.NONE
    repeat(5) { i ->
      val base = t0 + i * 4_000_000L
      stillWindows(15).map { it.copy(tsMs = base + (it.tsMs - t0)) }.forEach { c.onWindow(it) }
      c.notifyAutoStarted(base + 900_000L)
      (0 until 120).map { WindowInput(base + 900_000L + it * 10_000L, true, false) }.forEach { c.onWindow(it) }
      last = Decision.NONE
    }
    assertEquals(Decision.ENTER_OBSERVER, last) // 5回目の破棄で静観入り
    // 静観中: 45分完全静止で1回限り復活（REVIVE）
    var d = Decision.NONE
    (0 until 270).map { WindowInput(t0 + 25_000_000L + it * 10_000L, true, false) }.forEach { d = c.onWindow(it) }
    assertEquals(Decision.REVIVE, d)
    // 復活後のSTARTは通常どおり（REVIVEは1回限り）
    d = Decision.NONE
    stillWindows(15).map { it.copy(tsMs = t0 + 42_000_000L + (it.tsMs - t0)) }.forEach { d = c.onWindow(it) }
    assertEquals(Decision.START, d)
  }

  @Test fun `静観モードは翌睡眠帯開始で解除（帯外窓で解除される）`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    repeat(5) { i ->
      val base = t0 + i * 4_000_000L
      stillWindows(15).map { it.copy(tsMs = base + (it.tsMs - t0)) }.forEach { c.onWindow(it) }
      c.notifyAutoStarted(base + 900_000L)
      (0 until 120).map { WindowInput(base + 900_000L + it * 10_000L, true, false) }.forEach { c.onWindow(it) }
    }
    // 翌 20:59（帯外）を通過 → 解除
    val d = c.onWindow(WindowInput(SleepBandTestEpoch.at(20, 59), true, false))
    assertEquals(Decision.EXIT_OBSERVER, d)
  }
```

- [ ] **Step 2: テストが失敗することを確認**

Run: `export ANDROID_HOME=/home/yn4416/android-sdk && cd modules/nemly-sensor/android && ./gradlew testReleaseUnitTest --tests "expo.nemlysensor.AutoTrackControllerTest"`
Expected: FAIL（`notifyAutoStarted` 未定義・Decision メンバ不足）

- [ ] **Step 3: 実装を拡張する**

`AutoTrackController` に以下を追記（フィールドとメソッド）:

```kotlin
  // RECORDING(auto) 中の破棄判定
  private var autoStartMs = 0L
  private var autoStillCount = 0
  private val discardNeed = params.discardMinutes * 6

  // クールダウン
  private var discardAtMs = Long.MIN_VALUE
  private var coolDown = false

  // サイクル上限・静観
  private var cyclesInBand = 0
  private var observerMode = false
  private var reviveUsed = false
  private var reviveStillCount = 0
  private val reviveNeed = params.reviveStillMinutes * 6

  private var lastBandKey = ""

  /** Service が自動開始した直後に呼ぶ（破棄タイマの起点） */
  fun notifyAutoStarted(startMs: Long) {
    autoStartMs = startMs
    autoStillCount = 0
    cyclesInBand++
    lastBandKey = bandKeyOf(startMs)
  }

  /** Service がセッションを終えた（破棄/停止を反映）直後に呼ぶ */
  fun notifyAutoEnded(endMs: Long) { discardAtMs = endMs; coolDown = true }

  /** 自動停止（起床検知）ではクールダウンに入れない */
  fun notifyAutoStoppedByWake(endMs: Long) { coolDown = false }

  private fun bandKeyOf(ms: Long): String {
    val c = java.util.Calendar.getInstance()
    c.timeInMillis = ms
    // 睡眠帯の「開始日」をキーにする（22時開始なら当日日付・帯外は翌日に繰り上げ）
    var day = c.get(java.util.Calendar.DAY_OF_YEAR)
    if (c.get(java.util.Calendar.HOUR_OF_DAY) < params.bandStartHour) day -= 1
    return "${c.get(java.util.Calendar.YEAR)}-$day"
  }

  fun isObserver(): Boolean = observerMode
  fun cyclesInBand(): Int = cyclesInBand
  fun discardCount(): Int = cyclesInBand
```

`onWindow` を次の順序で書き換える（就寝判定の前段に静観/クールダウン処理を挿入）:

```kotlin
  fun onWindow(w: WindowInput): Decision {
    // 翌睡眠帯への切り替えで静観解除・カウンタリセット
    val key = bandKeyOf(w.tsMs)
    if (lastBandKey.isNotEmpty() && key != lastBandKey) {
      lastBandKey = key
      cyclesInBand = 0
      reviveUsed = false
      if (observerMode) { observerMode = false; return Decision.EXIT_OBSERVER }
    }
    if (manualRecording) return Decision.NONE
    if (!SleepBand.isInSleepWindow(w.tsMs, params.bandStartHour, params.bandEndHour)) {
      preStillCount = 0
      return Decision.NONE
    }

    // RECORDING(auto) 中: 20分完全静止→破棄
    if (autoStartMs != 0L) {
      if (w.isStill && !w.screenOn) autoStillCount++ else autoStillCount = 0
      if (autoStillCount >= discardNeed) {
        autoStartMs = 0L
        notifyAutoEnded(w.tsMs)
        if (cyclesInBand >= params.cycleLimit && !observerMode) {
          observerMode = true
          return Decision.ENTER_OBSERVER
        }
        return Decision.DISCARD
      }
      return Decision.NONE
    }

    // クールダウン: 起床動作（活動+画面ON）で即解除・それ以外は待つ
    if (coolDown) {
      if (!w.isStill && w.screenOn) { coolDown = false }
      else return Decision.NONE
    }

    // 静観モード: 45分完全静止で1回限り復活
    if (observerMode) {
      if (w.isStill && !w.screenOn) {
        reviveStillCount++
        if (!reviveUsed && reviveStillCount >= reviveNeed) {
          reviveUsed = true
          reviveStillCount = 0
          return Decision.REVIVE
        }
      } else reviveStillCount = 0
      return Decision.NONE
    }

    // 就寝検知（前置静止）
    if (w.isStill && !w.screenOn) {
      preStillCount++
      if (preStillCount >= preStillNeed) { preStillCount = 0; return Decision.START }
    } else preStillCount = 0
    return Decision.NONE
  }
```

- [ ] **Step 4: テストが通ることを確認**

Run: `export ANDROID_HOME=/home/yn4416/android-sdk && cd modules/nemly-sensor/android && ./gradlew testReleaseUnitTest --tests "expo.nemlysensor.AutoTrackControllerTest"`
Expected: PASS（10 tests）

- [ ] **Step 5: Commit**

```bash
cd ~/projects/nemly-app && git add modules/nemly-sensor/android/src/main/java/expo/nemlysensor/AutoTrackController.kt modules/nemly-sensor/android/src/test/java/expo/nemlysensor/AutoTrackControllerTest.kt
git commit -m "feat(autotrack): 破棄・クールダウン30分・サイクル上限5回・静観モード（45分復活・翌帯解除・test 4件追記）"
```

---

### Task 5: AutoTrackController — 起床検知（OR合成）とデータゼロ夜カウンタ

**Files:**
- Modify: `modules/nemly-sensor/android/src/main/java/expo/nemlysensor/AutoTrackController.kt`
- Test: `modules/nemly-sensor/android/src/test/java/expo/nemlysensor/AutoTrackControllerTest.kt`（追記）

- [ ] **Step 1: 失敗テストを追記する**

```kotlin
  // ---- Task 5: 起床検知 OR 合成 ----
  @Test fun `高活動率がしきい値超で自動停止判定`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    stillWindows(15).forEach { c.onWindow(it) }
    c.notifyAutoStarted(t0 + 900_000L)
    // 5分窓（30窓）の高活動率を閾値超にする: 28/30=93%
    var d = Decision.NONE
    (0 until 30).map { i ->
      WindowInput(t0 + 900_000L + i * 10_000L, isStill = i >= 28, screenOn = false)
    }.forEach { d = c.onWindow(it) }
    assertEquals(Decision.STOP, d)
  }

  @Test fun `画面ON継続8分で自動停止判定`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    stillWindows(15).forEach { c.onWindow(it) }
    c.notifyAutoStarted(t0 + 900_000L)
    var d = Decision.NONE
    (0 until 48).map { WindowInput(t0 + 900_000L + it * 10_000L, isStill = false, screenOn = true) }.forEach { d = c.onWindow(it) }
    assertEquals(Decision.STOP, d)
  }

  // ---- Task 5: データゼロ夜カウンタ（fail条件6の契約） ----
  @Test fun `ゼロ夜カウンタが帯単位で動く`() {
    val c = AutoTrackController(params(), nowMs = { t0 })
    c.markBandEvaluated(bandKeyOf$AutoTrackController(c, SleepBandTestEpoch.at(23, 0)), autoSessionSaved = false)
    assertEquals(1, c.zeroNightStreak())
    c.markBandEvaluated("k2", autoSessionSaved = true)
    assertEquals(0, c.zeroNightStreak())
  }
```

（`bandKeyOf$AutoTrackController` は private 参照のため実装側で `fun bandKeyForTest(ms: Long)` を公開して置き換えること・Step 3の実装に含める）

- [ ] **Step 2: テストが失敗することを確認**

Run: `export ANDROID_HOME=/home/yn4416/android-sdk && cd modules/nemly-sensor/android && ./gradlew testReleaseUnitTest --tests "expo.nemlysensor.AutoTrackControllerTest"`
Expected: FAIL（`onWindow` が STOP を返さない・`markBandEvaluated` 未定義）

- [ ] **Step 3: 実装を拡張する**

フィールド追記:

```kotlin
  // 起床検知（OR合成）
  private var highActCount = 0          // 5分窓=30窓の高活動フラグ数
  private var screenOnStreak = 0        // 画面ON継続窓数
  private val screenOnNeed = params.screenOnWakeMinutes * 6

  // データゼロ夜（fail条件6）
  private var zeroNightStreak = 0
```

`onWindow` の RECORDING(auto) ブロック内（破棄判定の後）に起床検知を追加:

```kotlin
    if (autoStartMs != 0L) {
      // 起床検知（OR合成）: 高活動率 or 画面ON継続
      if (w.isStill) highActCount = 0 else highActCount++
      if (highActCount >= 28) { // 5分窓で高活動率>=28/30
        highActCount = 0
        autoStartMs = 0L
        notifyAutoStoppedByWake(w.tsMs)
        return Decision.STOP
      }
      if (w.screenOn) screenOnStreak++ else screenOnStreak = 0
      if (screenOnStreak >= screenOnNeed) {
        screenOnStreak = 0
        autoStartMs = 0L
        notifyAutoStoppedByWake(w.tsMs)
        return Decision.STOP
      }
      // （既存の破棄判定ブロックをこの後に置く）
      ...
    }
```

メソッド追記（bandKey をテストから使えるよう公開）:

```kotlin
  fun bandKeyForTest(ms: Long): String = bandKeyOf(ms)

  /** Service が睡眠帯を締めた時（帯終了 or アプリ起動時の前晩評価）に呼ぶ */
  fun markBandEvaluated(bandKey: String, autoSessionSaved: Boolean) {
    zeroNightStreak = if (autoSessionSaved) 0 else zeroNightStreak + 1
  }

  fun zeroNightStreak(): Int = zeroNightStreak
```

- [ ] **Step 4: テストが通ることを確認**

Run: `export ANDROID_HOME=/home/yn4416/android-sdk && cd modules/nemly-sensor/android && ./gradlew testReleaseUnitTest --tests "expo.nemlysensor.AutoTrackControllerTest"`
Expected: PASS（13 tests）

- [ ] **Step 5: Commit**

```bash
cd ~/projects/nemly-app && git add modules/nemly-sensor/android/src/main/java/expo/nemlysensor/AutoTrackController.kt modules/nemly-sensor/android/src/test/java/expo/nemlysensor/AutoTrackControllerTest.kt
git commit -m "feat(autotrack): 起床検知OR合成（高活動率・画面ON継続）とデータゼロ夜カウンタ（test 3件追記）"
```

---

### Task 6: TelemetryLogger（破棄テレメトリJSONL・5MBローテーション）

**Files:**
- Create: `modules/nemly-sensor/android/src/main/java/expo/nemlysensor/AutoTrackTelemetry.kt`
- Test: `modules/nemly-sensor/android/src/test/java/expo/nemlysensor/AutoTrackTelemetryTest.kt`

- [ ] **Step 1: 失敗テストを書く（File出入りは抽象化してJVM test可にする）**

```kotlin
package expo.nemlysensor

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class AutoTrackTelemetryTest {
  private class FakeSink : AutoTrackTelemetry.Sink {
    val lines = mutableListOf<String>()
    var size = 0L
    override fun append(line: String) { lines.add(line); size += line.length }
    override fun currentSize(): Long = size
    override fun rotate() { lines.clear(); size = 0 }
  }

  @Test fun `破棄イベントが1行JSONで出る`() {
    val sink = FakeSink()
    val t = AutoTrackTelemetry(sink, maxBytes = 5_000_000)
    t.logDiscard(startMs = 1000, stationaryRates = listOf(1.0, 1.0, 0.5), activityRates = listOf(0.0, 0.1))
    assertEquals(1, sink.lines.size)
    assertTrue(sink.lines[0].contains("\"type\":\"discard\""))
    assertTrue(sink.lines[0].contains("\"startMs\":1000"))
  }

  @Test fun `上限超過でローテーションする`() {
    val sink = FakeSink()
    val t = AutoTrackTelemetry(sink, maxBytes = 100)
    t.logDiscard(1, listOf(1.0), listOf(0.0))
    t.logDiscard(2, listOf(1.0), listOf(0.0))
    assertTrue(sink.currentSize() < 100 || sink.lines.size == 1) // ローテ後は先頭から
  }
}
```

- [ ] **Step 2: テストが失敗することを確認**

Run: `export ANDROID_HOME=/home/yn4416/android-sdk && cd modules/nemly-sensor/android && ./gradlew testReleaseUnitTest --tests "expo.nemlysensor.AutoTrackTelemetryTest"`
Expected: FAIL（`AutoTrackTelemetry` unresolved）

- [ ] **Step 3: 最小実装**

```kotlin
package expo.nemlysensor

/**
 * 破棄テレメトリ（spec §5・JSONL・端末ローカルのみ・外部送信なし・5MBローテーション）
 * 実ファイル出入りは Service 側の Sink 実装（files/autoTrackTelemetry.jsonl）で行う
 */
class AutoTrackTelemetry(private val sink: Sink, private val maxBytes: Long) {
  interface Sink {
    fun append(line: String)
    fun currentSize(): Long
    fun rotate()
  }

  fun logDiscard(startMs: Long, stationaryRates: List<Double>, activityRates: List<Double>) {
    if (sink.currentSize() > maxBytes) sink.rotate()
    val line = "{\"ts\":${System.currentTimeMillis()},\"type\":\"discard\",\"startMs\":$startMs," +
      "\"stationaryRates\":${ratesToJson(stationaryRates)},\"activityRates\":${ratesToJson(activityRates)}}\n"
    sink.append(line)
  }

  fun logEvent(type: String, extra: String = "") {
    if (sink.currentSize() > maxBytes) sink.rotate()
    sink.append("{\"ts\":${System.currentTimeMillis()},\"type\":\"$type\"$extra}\n")
  }

  private fun ratesToJson(v: List<Double>): String = v.joinToString(",", "[", "]") { d -> d.toString() }
}
```

- [ ] **Step 4: テストが通ることを確認**

Run: `export ANDROID_HOME=/home/yn4416/android-sdk && cd modules/nemly-sensor/android && ./gradlew testReleaseUnitTest --tests "expo.nemlysensor.AutoTrackTelemetryTest"`
Expected: PASS（2 tests）

- [ ] **Step 5: Commit**

```bash
cd ~/projects/nemly-app && git add modules/nemly-sensor/android/src/main/java/expo/nemlysensor/AutoTrackTelemetry.kt modules/nemly-sensor/android/src/test/java/expo/nemlysensor/AutoTrackTelemetryTest.kt
git commit -m "feat(autotrack): 破棄テレメトリJSONL（ローカルのみ・5MBローテーション）"
```

---

### Task 7: Kotlin DB（native_sessions.origin列・onUpgrade初実装）

**Files:**
- Modify: `modules/nemly-sensor/android/src/main/java/expo/nemlysensor/SensorDbHelper.kt`
- Test: `modules/nemly-sensor/android/src/androidTest/java/expo/nemlysensor/SensorDbHelperInstrumentedTest.kt`（追記・実機/エミュレータ必要）

- [ ] **Step 1: onCreate/onUpgrade を書き換える**

`SensorDbHelper.kt` の `native_sessions` CREATE文に `origin TEXT NOT NULL DEFAULT 'manual'` を追加し・DBバージョンを 2 へ上げ・onUpgrade を実装する（spec §8・現状のバージョン定数を確認してから+1）:

```kotlin
      "CREATE TABLE IF NOT EXISTS native_sessions (" +
        "session_id TEXT PRIMARY KEY, started_at_ms INTEGER NOT NULL, ended_at_ms INTEGER, " +
        "end_reason TEXT, status TEXT NOT NULL, retry_count INTEGER NOT NULL DEFAULT 0, " +
        "origin TEXT NOT NULL DEFAULT 'manual')"
```

```kotlin
  override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
    if (oldVersion < 2) {
      // v2: 自動記録 origin 列（spec §8・既存行は 'manual' が DEFAULT で入る・データ非破壊）
      db.execSQL("ALTER TABLE native_sessions ADD COLUMN origin TEXT NOT NULL DEFAULT 'manual'")
    }
  }
```

- [ ] **Step 2: 既存instrumented testにorigin契約を追記**

`SensorDbHelperInstrumentedTest.kt` に追記（既存テストのヘルパーに倣う・挿入関数名は実装時に合わせる）:

```kotlin
  @Test fun v2Migration_keepsExistingRows_andDefaultsManual() {
    // v1 DB（origin列なし）を手作り→ reopen で onUpgrade → 既存行保持+origin='manual'
    val ctx = androidx.test.core.app.ApplicationProvider.getApplicationContext<android.content.Context>()
    ctx.deleteDatabase("mig-test.db")
    val c = ctx.openOrCreateDatabase("mig-test.db", android.content.Context.MODE_PRIVATE, null)
    c.execSQL("CREATE TABLE native_sessions (session_id TEXT PRIMARY KEY, started_at_ms INTEGER NOT NULL, ended_at_ms INTEGER, end_reason TEXT, status TEXT NOT NULL, retry_count INTEGER NOT NULL DEFAULT 0)")
    c.execSQL("PRAGMA user_version = 1")
    c.execSQL("INSERT INTO native_sessions VALUES ('s1', 1, 2, 'timer', 'finished', 0)")
    c.close()
    val helper = SensorDbHelper.createForTest(ctx, "mig-test.db")
    helper.writableDatabase.use { db ->
      val cur = db.rawQuery("SELECT origin FROM native_sessions WHERE session_id='s1'", null)
      cur.moveToFirst()
      org.junit.Assert.assertEquals("manual", cur.getString(0))
      cur.close()
    }
  }
```

- [ ] **Step 3: 全Kotlin unit test を実行して既存が壊れないことを確認（instrumented testは実機節で実施）**

Run: `export ANDROID_HOME=/home/yn4416/android-sdk && cd modules/nemly-sensor/android && ./gradlew testReleaseUnitTest`
Expected: PASS（既存 WindowAggregatorTest 等も含め全緑）

- [ ] **Step 4: Commit**

```bash
cd ~/projects/nemly-app && git add modules/nemly-sensor/android/src/main/java/expo/nemlysensor/SensorDbHelper.kt modules/nemly-sensor/android/src/androidTest/java/expo/nemlysensor/SensorDbHelperInstrumentedTest.kt
git commit -m "feat(autotrack): native_sessionsにorigin列（DB v2・onUpgrade初実装・データ非破壊）"
```

---

### Task 8: NemlySensorService 統合（2状態・通知・ScreenReceiver・BOOT復帰）

**Files:**
- Modify: `modules/nemly-sensor/android/src/main/java/expo/nemlysensor/NemlySensorService.kt`（現行: 30行目クラス・64 onStartCommand・106 scheduleAutoStop・152 onSensorChanged・189 finishSession）
- Create: `modules/nemly-sensor/android/src/main/java/expo/nemlysensor/AutoTrackBootReceiver.kt`
- Modify: `modules/nemly-sensor/android/src/main/AndroidManifest.xml`

- [ ] **Step 1: Service にMONITOR状態とコントローラ駆動を追加**

`NemlySensorService.kt` への追記（既存メンバは残す・概略はこの形・既存関数名と突き合わせて統合）:

```kotlin
  companion object {
    // （既存定数に追加）
    const val ACTION_MONITOR_START = "expo.nemlysensor.ACTION_MONITOR_START"
    const val PREF_AUTOTRACK = "auto_track_state"
  }

  private lateinit var controller: AutoTrackController
  private lateinit var telemetry: AutoTrackTelemetry
  private lateinit var params: AutoTrackParams
  private var mode = Mode.MANUAL_OFF // MANUAL_OFF / MONITOR / RECORDING_AUTO / RECORDING_MANUAL
  private var pendingStill = false
  private var pendingScreenOn = false

  enum class Mode { MANUAL_OFF, MONITOR, RECORDING_AUTO, RECORDING_MANUAL }
```

`onSensorChanged`（既存152行目付近）の窓確定箇所で、10秒窓ごとに:

```kotlin
      // MONITOR/RECORDING_AUTO 中は 10秒窓をコントローラへ流す
      if (mode == Mode.MONITOR || mode == Mode.RECORDING_AUTO) {
        val decision = controller.onWindow(
          WindowInput(System.currentTimeMillis(), pendingStill, pendingScreenOn)
        )
        handleDecision(decision)
      }
```

`handleDecision` を新設:

```kotlin
  private fun handleDecision(d: Decision) {
    when (d) {
      Decision.START -> startAutoRecording()
      Decision.DISCARD -> discardAutoSession()
      Decision.STOP -> stopAutoSession("wake")
      Decision.ENTER_OBSERVER -> { updateNotification("自動検知 一時抑制中") }
      Decision.EXIT_OBSERVER -> { updateNotification("自動記録待機中") }
      Decision.REVIVE -> updateNotification("自動記録待機中")
      Decision.NONE -> {}
    }
  }

  private fun startAutoRecording() {
    mode = Mode.RECORDING_AUTO
    startRecordingInternal(origin = "auto") // 既存の startRecording 経路を origin 引数化して呼ぶ
    controller.notifyAutoStarted(System.currentTimeMillis())
    updateNotification("自動記録中（自動）")
  }

  private fun discardAutoSession() {
    // samplesをDBに書かず破棄・テレメトリのみ出す（spec §5）
    telemetry.logDiscard(controller.bandKeyForTest(System.currentTimeMillis()), listOf(), listOf())
    stopRecordingInternal(commit = false, reason = "auto_discard")
    mode = Mode.MONITOR
    controller.notifyAutoEnded(System.currentTimeMillis())
    updateNotification("自動記録待機中")
  }

  private fun stopAutoSession(reason: String) {
    stopRecordingInternal(commit = true, reason = "auto_$reason") // origin=auto のまま保存
    mode = Mode.MONITOR
    controller.notifyAutoStoppedByWake(System.currentTimeMillis())
    updateNotification("自動記録待機中")
  }
```

`handleDecision` 以外の統合ポイント（既存関数への追記）:

- `onSensorChanged` の窓確定時に `pendingStill`/`pendingScreenOn` を更新（静止判定は既存の活動フラグから・画面状態は `PowerManager.isInteractive` を窓ごとに取得）
- 睡眠帯締め処理: `onStartCommand` の `ACTION_STOP`/帯終了検知時（帯が変わった最初の窓）に `controller.markBandEvaluated(controller.bandKeyForTest(now), autoSessionSaved = セッション保存の有無)` を呼ぶ（fail条件6の契約源）
- **exemption確認（spec §9）**: `onCreate` で `PowerManager.isIgnoringBatteryOptimizations(packageName)` を確認し・未除外なら「電池最適化の対象外に設定してください」の通知+設定画面への遷移Intent（`Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`・`ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS` フォールバック）を通知アクションに付ける。未除外の間は毎回表示（r3指摘対応）
- 通知チャンネルは既存 `CHANNEL_ID = "nemly_recording"` を再利用・文言のみ差し替え

注: `startRecordingInternal(origin)` / `stopRecordingInternal(commit, reason)` は既存 `startRecording`/`finishSession`（189行目）を origin引数・commit引数付きへリファクタしたもの。**破棄時は samples INSERT と native_sessions INSERT を両方スキップ**し・テレメトリのみ書く。

- [ ] **Step 2: 通知・BOOT受信・状態永続化**

`AutoTrackBootReceiver.kt` を新規作成:

```kotlin
package expo.nemlysensor

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** BOOT_COMPLETED後のMONITOR自動復帰（spec §2） */
class AutoTrackBootReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action == Intent.ACTION_BOOT_COMPLETED) {
      val prefs = context.getSharedPreferences(PREF_AUTOTRACK_NAME, Context.MODE_PRIVATE)
      if (prefs.getBoolean("auto_track_enabled", true)) {
        context.startForegroundService(Intent(context, NemlySensorService::class.java).apply {
          action = NemlySensorService.ACTION_MONITOR_START
        })
      }
    }
  }
}

const val PREF_AUTOTRACK_NAME = "auto_track_state"
```

`AndroidManifest.xml` に追記:

```xml
    <uses-permission android:name="android.permission.RECEIVE_BOOT_COMPLETED" />
    <receiver android:name=".AutoTrackBootReceiver" android:exported="false">
      <intent-filter>
        <action android:name="android.intent.action.BOOT_COMPLETED" />
      </intent-filter>
    </receiver>
```

状態永続化（spec §5 r4）: mode遷移のたびに `getSharedPreferences(PREF_AUTOTRACK_NAME, MODE_PRIVATE).edit().putString("mode", mode.name).apply()` を呼ぶヘルパー `persistMode()` を Service に追加し・`onCreate` で復元する（`auto_track_enabled=false` なら MANUAL_OFF のまま）。

- [ ] **Step 3: 全Kotlin unit test が壊れていないことを確認**

Run: `export ANDROID_HOME=/home/yn4416/android-sdk && cd modules/nemly-sensor/android && ./gradlew testReleaseUnitTest`
Expected: PASS（全緑・Service統合はinstrumented/実機で検証）

- [ ] **Step 4: Commit**

```bash
cd ~/projects/nemly-app && git add modules/nemly-sensor/android/src/main/java/expo/nemlysensor/NemlySensorService.kt modules/nemly-sensor/android/src/main/java/expo/nemlysensor/AutoTrackBootReceiver.kt modules/nemly-sensor/android/src/main/AndroidManifest.xml
git commit -m "feat(autotrack): Service 2状態統合（MONITOR/RECORDING_AUTO・破棄経路・通知・BOOT復帰・状態永続化）"
```

---

### Task 9: TS v6マイグレーション（sleep_sessions.origin・checksum契約）

**Files:**
- Modify: `src/lib/migration/migrations.ts`（v6を末尾に追加・DDL/checksumは migrationRunner が計算）
- Test: `src/lib/migration/__tests__/migrations.test.ts`（追記）

- [ ] **Step 1: 失敗テストを追記する**

```typescript
describe("v6 migration (autotrack origin)", () => {
  it("sleep_sessions に origin 列を追加し・既存行は 'manual'", async () => {
    const db = await makeV5Db(); // 既存テストのヘルパー（v1〜v5適用済みのfake DB）
    await migrationRunner.run(db, MIGRATIONS, adapter);
    const rows = await dbAll(db, "SELECT origin FROM sleep_sessions LIMIT 1");
    expect(rows[0].origin).toBe("manual");
    const cols = await dbAll(db, "PRAGMA table_info(sleep_sessions)");
    const originCol = cols.find((c: any) => c.name === "origin");
    expect(originCol.notnull).toBe(1);
    expect(originCol.dflt_value).toBe("'manual'");
  });

  it("checksum が schema_migrations に記録される", async () => {
    const db = await makeV5Db();
    await migrationRunner.run(db, MIGRATIONS, adapter);
    const row = await dbAll(db, "SELECT checksum FROM schema_migrations WHERE version=6");
    expect(row[0].checksum).toMatch(/^[0-9a-f]{64}$/);
  });
});
```

- [ ] **Step 2: テストが失敗することを確認**

Run: `cd ~/projects/nemly-app && npx jest src/lib/migration/__tests__/migrations.test.ts`
Expected: FAIL（v6が存在せず version=6 行が取れない）

- [ ] **Step 3: v6マイグレーションを追加する**

`migrations.ts` の MIGRATIONS 配列末尾に追記（**12-06正典のA案方式: ALTER TABLE ADD COLUMN型・fail-fast**）:

```typescript
{
  version: 6,
  name: "autotrack_origin",
  ddl: `ALTER TABLE sleep_sessions ADD COLUMN origin TEXT NOT NULL DEFAULT 'manual'`,
},
```

（既存のMigration型が name/ddl を要求する形なら既存v5エントリに倣う。checksumは migrationRunner がDDL文字列から計算する仕組みをそのまま使う）

- [ ] **Step 4: テストが通ることを確認**

Run: `cd ~/projects/nemly-app && npx jest src/lib/migration/__tests__/migrations.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
cd ~/projects/nemly-app && git add src/lib/migration/migrations.ts src/lib/migration/__tests__/migrations.test.ts
git commit -m "feat(autotrack): v6マイグレーション（sleep_sessions.origin・ALTER ADD COLUMN型・checksum契約）"
```

---

### Task 10: TS契約拡張（origin取得・セッション種別表示）

**Files:**
- Modify: `src/lib/sqliteRepository.ts`（sleep_sessionsのSELECT/INSERTに origin を含める）
- Modify: `src/lib/sensor/sensorImport.ts`（native_sessions.origin を sleep_sessions.origin へ写す）
- Test: `src/lib/__tests__/repository.origin.test.ts`（新規）

- [ ] **Step 1: 失敗テストを書く**

```typescript
import { makeFakeDb } from "./helpers/makeFakeDb"; // 既存テストヘルパーに倣う

describe("origin contract", () => {
  it("import後の sleep_sessions.origin に native の origin が入る", async () => {
    const db = await makeFakeDb();
    // native_sessions に origin='auto' で仮投入 → import 実行 → originが伝播
    await db.runAsync(
      "INSERT INTO native_sessions (session_id, started_at_ms, ended_at_ms, end_reason, status, retry_count, origin) VALUES ('n1', 1, 2, 'timer', 'finished', 0, 'auto')"
    );
    // （既存 import ヘルパーで n1 を取り込む・関数名は sensorImport.ts の公開APIに合わせる）
    const { importNativeSession } = await import("@/lib/sensor/sensorImport");
    await importNativeSession("n1");
    const row = await db.getFirstAsync<{ origin: string }>("SELECT origin FROM sleep_sessions WHERE native_session_id='n1'");
    expect(row?.origin).toBe("auto");
  });

  it("手動開始の sleep_sessions.origin は 'manual'", async () => {
    const db = await makeFakeDb();
    await db.runAsync(
      "INSERT INTO native_sessions (session_id, started_at_ms, ended_at_ms, end_reason, status, retry_count, origin) VALUES ('n2', 3, 4, 'timer', 'finished', 0, 'manual')"
    );
    const { importNativeSession } = await import("@/lib/sensor/sensorImport");
    await importNativeSession("n2");
    const row = await db.getFirstAsync<{ origin: string }>("SELECT origin FROM sleep_sessions WHERE native_session_id='n2'");
    expect(row?.origin).toBe("manual");
  });
});
```

- [ ] **Step 2: テストが失敗することを確認**

Run: `cd ~/projects/nemly-app && npx jest src/lib/__tests__/repository.origin.test.ts`
Expected: FAIL（origin列がSELECT/INSERTに含まれず undefined）

- [ ] **Step 3: 実装する**

- `sensorImport.ts` の INSERT文（sleep_sessionsへの仮登録・既存該当箇所）に `origin` を追加し・`SELECT ... FROM native_sessions` の読み出し列に `origin` を足して値を引き渡す
- `sqliteRepository.ts` の sleep_sessions SELECT（一覧・詳細）に `origin` 列を追加し・戻り値型に `origin: "auto" | "manual"` を付ける

- [ ] **Step 4: テストが通ることを確認**

Run: `cd ~/projects/nemly-app && npx jest src/lib/__tests__/repository.origin.test.ts`
Expected: PASS（2 tests）

- [ ] **Step 5: 既存jestが全て緑であることを確認**

Run: `cd ~/projects/nemly-app && npx jest`
Expected: PASS（既存103+新規・全緑）

- [ ] **Step 6: Commit**

```bash
cd ~/projects/nemly-app && git add src/lib/sqliteRepository.ts src/lib/sensor/sensorImport.ts src/lib/__tests__/repository.origin.test.ts
git commit -m "feat(autotrack): origin契約をTS側へ伝播（import経路・リポジトリ・test 2件）"
```

---

### Task 11: UI（auto中手動開始の確認ダイアログ・セッション表示ラベル・exemption案内）

**Files:**
- Modify: `src/app/index.tsx`（計測開始tap時の確認ダイアログ・状態バッジ）
- Create: `src/components/AutoTrackDialog.tsx`（確認ダイアログ部品）

- [ ] **Step 1: 確認ダイアログ部品を作る**

```tsx
import { Alert } from "react-native";

/** auto記録中に手動開始がtapされた時の確認（spec §7・文言は「データは消えません」を必ず含む） */
export function confirmSwitchToManual(onConfirm: () => void): void {
  Alert.alert(
    "自動記録を切り替えますか？",
    "現在の自動記録を終了して手動記録を開始します（データは消えません）。",
    [
      { text: "キャンセル", style: "cancel" },
      { text: "切り替える", style: "destructive", onPress: onConfirm },
    ]
  );
}
```

- [ ] **Step 2: index.tsx に統合する**

既存の計測開始 `Pressable`（`handleStart` 相当・現行223行目付近の取り込み経路とは別の開始ハンドラ）の先頭に:

```tsx
import { confirmSwitchToManual } from "@/components/AutoTrackDialog";

// getStatus の mode が RECORDING_AUTO の時は確認ダイアログ経由にする
const startPressed = () => {
  if (status?.mode === "RECORDING_AUTO") {
    confirmSwitchToManual(() => {
      // auto終了→手動開始（順序厳守・spec §7）
      stopRecording();
      startRecording();
    });
    return;
  }
  startRecording();
};
```

`status` は既存 `getStatus`（Module 100行目）の戻り値へ `mode: "MANUAL_OFF" | "MONITOR" | "RECORDING_AUTO" | "RECORDING_MANUAL"` を追加して供給する（Kotlin側 `getStatus` Function の返却mapに `mode` を足す・Task 8の persistMode と同じ値）。

さらにホーム画面の現在状態表示にMONITOR時は「自動記録待機中」・静観時は「一時抑制中」のバッジを追加（既存ステータス表示領域へ `Text` 1行追加）。

- [ ] **Step 3: 型チェック・既存テストが通ることを確認**

Run: `cd ~/projects/nemly-app && npx tsc --noEmit && npx jest`
Expected: EXIT=0・全緑

- [ ] **Step 4: Commit**

```bash
cd ~/projects/nemly-app && git add src/app/index.tsx src/components/AutoTrackDialog.tsx
git commit -m "feat(autotrack): auto中手動開始の確認ダイアログ（データは消えません）+状態バッジ"
```

---

### Task 12: 仕上げ（全テスト・lint・明示未実施項目）

- [ ] **Step 1: 全検証コマンドを実行する**

```bash
export ANDROID_HOME=/home/yn4416/android-sdk
cd ~/projects/nemly-app
npx jest            # 全TS test
npx tsc --noEmit    # 型チェック
cd modules/nemly-sensor/android && ./gradlew testReleaseUnitTest   # 全Kotlin unit test
```

Expected: 3コマンド全て EXIT=0

- [ ] **Step 2: 未実施項目を完了報告に明記する（実装完了の範囲）**

本planの完了=コード+全テスト緑。以下は**実機Phase移行（spec §3）での検証**であり本planでは未実施と明記する: Doze複数晩・同時リスナー1晩・スワイプ/kill/再起動3事象・exemption遷移Intent・静観→翌帯解除の実測・instrumented test（エミュレータ/実機）。

- [ ] **Step 3: Commit（空コミットは作らない・変更があればのみ）**

```bash
cd ~/projects/nemly-app && git status --short && git add -u && git commit -m "chore(autotrack): 全テスト緑確認後の微修正（あれば）" || echo "変更なし"
```

---

## 実行順序と依存

Task 1→2→3→4→5→6（Kotlin純粋ロジック群・並行可だが番号順を推奨）→7（Kotlin DB）→8（Service統合）→9→10（TS側）→11（UI）→12（仕上げ）。

## 実装完了判定（spec §12準拠）

コード+全テスト緑で「**実装完了**」・「**自動記録ができる」完了はPhase 1実機ゲート合格まで主張しない**。
