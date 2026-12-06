import React from "react";
import TestRenderer from "react-test-renderer";

import { ConfirmDialog } from "../ConfirmDialog";
import { renderUI } from "./renderUI";

async function actPress(renderer: TestRenderer.ReactTestRenderer, testID: string): Promise<void> {
  await TestRenderer.act(async () => {
    renderer.root.findByProps({ testID }).props.onPress();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("ConfirmDialog", () => {
  it("visible=true のときタイトル・メッセージ・確認/キャンセルの2ボタンを描画する", async () => {
    const renderer = await renderUI(
      <ConfirmDialog
        visible
        title="セッションを削除"
        message="この記録と校正データも削除されます。"
        confirmLabel="削除する"
        cancelLabel="キャンセル"
        onConfirm={jest.fn()}
        onCancel={jest.fn()}
      />,
    );
    const tree = renderer.toJSON();
    expect(tree).toMatchSnapshot();
    expect(renderer.root.findByProps({ testID: "confirm-dialog-confirm" })).toBeTruthy();
    expect(renderer.root.findByProps({ testID: "confirm-dialog-cancel" })).toBeTruthy();
  });

  it("visible=false のときは何も描画しない", async () => {
    const renderer = await renderUI(
      <ConfirmDialog
        visible={false}
        title="x"
        message="y"
        confirmLabel="削除する"
        cancelLabel="キャンセル"
        onConfirm={jest.fn()}
        onCancel={jest.fn()}
      />,
    );
    expect(renderer.toJSON()).toBeNull();
  });

  it("確認ボタン押下でonConfirm・キャンセル押下でonCancelが1回ずつ呼ばれる", async () => {
    const onConfirm = jest.fn();
    const onCancel = jest.fn();
    const renderer = await renderUI(
      <ConfirmDialog
        visible
        title="削除"
        message="よろしいですか？"
        confirmLabel="削除する"
        cancelLabel="キャンセル"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );
    await actPress(renderer, "confirm-dialog-cancel");
    await actPress(renderer, "confirm-dialog-confirm");
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
