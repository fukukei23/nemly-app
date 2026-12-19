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
