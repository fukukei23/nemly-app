package expo.nemlysensor

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** BOOT_COMPLETED後のMONITOR自動復帰（spec §2） */
class AutoTrackBootReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action == Intent.ACTION_BOOT_COMPLETED) {
      val prefs = context.getSharedPreferences(NemlySensorService.PREF_AUTOTRACK_NAME, Context.MODE_PRIVATE)
      if (prefs.getBoolean("auto_track_enabled", true)) {
        context.startForegroundService(
          Intent(context, NemlySensorService::class.java).apply {
            action = NemlySensorService.ACTION_MONITOR_START
          }
        )
      }
    }
  }
}
