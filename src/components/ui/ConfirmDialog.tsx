import React from "react";
import { Modal, Pressable, StyleSheet, Text, View } from "react-native";

import { theme } from "@/constants/theme";

/** 破壊操作の確認ダイアログ（深夜パレット統一・ResultDialogの2ボタン版） */
export function ConfirmDialog({
  visible,
  title,
  message,
  confirmLabel,
  cancelLabel,
  onConfirm,
  onCancel,
}: {
  visible: boolean;
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  if (!visible) return null;
  return (
    <Modal transparent visible={visible} animationType="none" onRequestClose={onCancel}>
      <View style={styles.overlay}>
        <View style={styles.card}>
          <View style={styles.accentBar} />
          <Text style={styles.title}>{title}</Text>
          <Text style={styles.message}>{message}</Text>
          <View style={styles.buttonRow}>
            <Pressable
              style={[styles.button, styles.cancelButton]}
              onPress={onCancel}
              testID="confirm-dialog-cancel"
            >
              <Text style={styles.cancelText}>{cancelLabel}</Text>
            </Pressable>
            <Pressable
              style={[styles.button, styles.confirmButton]}
              onPress={onConfirm}
              testID="confirm-dialog-confirm"
            >
              <Text style={styles.confirmText}>{confirmLabel}</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: "rgba(15, 20, 32, 0.8)",
    alignItems: "center",
    justifyContent: "center",
    padding: theme.spacing.lg,
  },
  card: {
    backgroundColor: theme.colors.surface,
    borderRadius: theme.radius.card,
    padding: theme.spacing.card,
    width: "100%",
    maxWidth: 360,
  },
  accentBar: {
    height: 4,
    borderRadius: theme.radius.chip,
    marginBottom: theme.spacing.md,
    backgroundColor: theme.colors.danger,
  },
  title: {
    ...theme.typography.section,
    color: theme.colors.text,
  },
  message: {
    ...theme.typography.body,
    color: theme.colors.text,
    marginTop: theme.spacing.sm,
  },
  buttonRow: {
    flexDirection: "row",
    gap: theme.spacing.sm,
    marginTop: theme.spacing.lg,
  },
  button: {
    flex: 1,
    borderRadius: theme.radius.card,
    borderWidth: 1,
    alignItems: "center",
    padding: theme.spacing.md,
  },
  cancelButton: { borderColor: theme.colors.textSub },
  confirmButton: { borderColor: theme.colors.danger },
  cancelText: { ...theme.typography.body, color: theme.colors.textSub },
  confirmText: { ...theme.typography.body, color: theme.colors.danger },
});
