import React from "react";
import TestRenderer from "react-test-renderer";

import { DeleteSessionSection } from "../DeleteSessionSection";
import { deleteSession } from "@/lib/repository";

jest.mock("@/lib/repository", () => ({
  deleteSession: jest.fn(),
}));

const mockDeleteSession = deleteSession as jest.Mock;

async function createSection(
  props: { sessionId: number; onDeleted: () => void },
): Promise<TestRenderer.ReactTestRenderer> {
  let renderer!: TestRenderer.ReactTestRenderer;
  await TestRenderer.act(async () => {
    renderer = TestRenderer.create(<DeleteSessionSection {...props} />);
  });
  return renderer;
}

async function actPress(
  renderer: TestRenderer.ReactTestRenderer,
  testID: string,
): Promise<void> {
  await TestRenderer.act(async () => {
    renderer.root.findByProps({ testID }).props.onPress();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("DeleteSessionSection", () => {
  beforeEach(() => {
    mockDeleteSession.mockReset();
  });

  it("削除ボタンが表示され・初期状態ではdeleteSessionを呼ばない", async () => {
    const renderer = await createSection({ sessionId: 7, onDeleted: jest.fn() });
    expect(renderer.root.findByProps({ testID: "session-delete-button" })).toBeTruthy();
    expect(mockDeleteSession).not.toHaveBeenCalled();
  });

  it("削除ボタン押下で確認ダイアログが出る（この段階ではdeleteSession未呼び出し）", async () => {
    const renderer = await createSection({ sessionId: 7, onDeleted: jest.fn() });
    await actPress(renderer, "session-delete-button");
    expect(renderer.root.findByProps({ testID: "confirm-dialog-confirm" })).toBeTruthy();
    expect(mockDeleteSession).not.toHaveBeenCalled();
  });

  it("確認ダイアログでキャンセルすると閉じ・deleteSessionもonDeletedも呼ばれない", async () => {
    const onDeleted = jest.fn();
    const renderer = await createSection({ sessionId: 7, onDeleted });
    await actPress(renderer, "session-delete-button");
    await actPress(renderer, "confirm-dialog-cancel");
    expect(() =>
      renderer.root.findByProps({ testID: "confirm-dialog-confirm" }),
    ).toThrow();
    expect(mockDeleteSession).not.toHaveBeenCalled();
    expect(onDeleted).not.toHaveBeenCalled();
  });

  it("確認で削除すると sessionId で deleteSession を呼び・成功時に onDeleted が呼ばれる", async () => {
    mockDeleteSession.mockResolvedValue(undefined);
    const onDeleted = jest.fn();
    const renderer = await createSection({ sessionId: 7, onDeleted });
    await actPress(renderer, "session-delete-button");
    await actPress(renderer, "confirm-dialog-confirm");
    expect(mockDeleteSession).toHaveBeenCalledTimes(1);
    expect(mockDeleteSession).toHaveBeenCalledWith(7);
    expect(onDeleted).toHaveBeenCalledTimes(1);
  });

  it("deleteSessionが失敗したら onDeleted を呼ばずエラーダイアログを表示する", async () => {
    mockDeleteSession.mockRejectedValue(new Error("DB書込失敗"));
    const onDeleted = jest.fn();
    const renderer = await createSection({ sessionId: 7, onDeleted });
    await actPress(renderer, "session-delete-button");
    await actPress(renderer, "confirm-dialog-confirm");
    expect(mockDeleteSession).toHaveBeenCalledTimes(1);
    expect(onDeleted).not.toHaveBeenCalled();
    expect(renderer.root.findByProps({ testID: "result-dialog-ok" })).toBeTruthy();
  });
});
