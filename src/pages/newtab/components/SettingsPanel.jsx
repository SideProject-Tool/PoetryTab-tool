import { useState, useCallback, useEffect, Suspense, lazy } from "react";
import { IoSettingsOutline as SettingsIcon } from "react-icons/io5";

const SettingsModal = lazy(() => import("./SettingsModal"));

/**
 * 设置入口（齿轮按钮常驻主包）：点开后才按需加载设置弹窗主体（SettingsModal，含词库管理等重内容），
 * 压缩新标签页主包体积、加快首帧。
 */
export default function SettingsPanel({ col, openSyncSignal = 0 }) {
  const [isOpen, setIsOpen] = useState(false);
  const [initialTab, setInitialTab] = useState("look");
  const close = useCallback(() => setIsOpen(false), []);
  /* 右上角“未上传”提示点击后直接打开设置弹窗的云同步标签页 */
  useEffect(() => {
    if (openSyncSignal > 0) {
      setInitialTab("sync");
      setIsOpen(true);
    }
  }, [openSyncSignal]);
  const openSettings = () => {
    setInitialTab("look");
    setIsOpen(true);
  };

  return (
    <div className="settings-container">
      <button className="settings-trigger" onClick={openSettings} type="button" title="设置">
        <SettingsIcon className="w-6 h-6" />
      </button>

      {isOpen && (
        <Suspense fallback={null}>
          <SettingsModal key={`${initialTab}-${openSyncSignal}`} col={col} onClose={close} initialTab={initialTab} />
        </Suspense>
      )}
    </div>
  );
}
