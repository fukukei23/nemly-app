import React, { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { deleteSession } from "@/lib/repository";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { ResultDialog } from "@/components/ui/ResultDialog";
import { theme } from "@/constants/theme";

/**
 * 詳細画面の削除フロー（ボタン → 確認ダイアログ → deleteSession → onDeleted）。
 * repository の deleteSession は sensor_verdicts / amplitude_samples / sleep_stages を
 * 同一 tx で追従削除する（MLR r2 承認事項B(a)案）。
 */
export function DeleteSessionSection({
  sessionId,
  onDeleted,
}: {
  sessionId: number;
  onDeleted: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleConfirmDelete = async () => {
    setDeleting(true);
    try {
      await deleteSession(sessionId);
      // 成功時は onDeleted で画面をpopする・pop後の setState を避けるためここで終了
      onDeleted();
    } catch (err) {
      setDeleting(false);
      setConfirming(false);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <View style={styles.container}>
      <Pressable
        style={styles.deleteButton}
        onPress={() => setConfirming(true)}
        disabled={deleting}
        testID="session-delete-button"
      >
        <Text style={styles.deleteText}>{deleting ? "削除中…" : "セッションを削除"}</Text>
      </Pressable>

      <ConfirmDialog
        visible={confirming && !deleting}
        title="セッションを削除"
        message="この記録と校正データも削除されます。元に戻せません。"
        confirmLabel="削除する"
        cancelLabel="キャンセル"
        onConfirm={handleConfirmDelete}
        onCancel={() => setConfirming(false)}
      />

      <ResultDialog
        visible={error !== null}
        title="削除に失敗しました"
        message={error ?? ""}
        tone="fail"
        onClose={() => setError(null)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { marginTop: theme.spacing.lg },
  deleteButton: {
    borderWidth: 1,
    borderColor: theme.colors.danger,
    borderRadius: theme.radius.card,
    alignItems: "center",
    padding: theme.spacing.md,
  },
  deleteText: { ...theme.typography.body, color: theme.colors.danger },
});
