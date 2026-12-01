// Nạp lớp providers/ cho app web (index.html): registry.json + adapter + License Gate → window.PiToonProviders.
import * as PV from "./index.js";

const reg = await PV.loadRegistry(new URL("./registry.json", import.meta.url).href);
try {
  // Chuyển key Gemini miễn phí cũ (pt_gkey) sang ô GEMINI_API_KEY mới — vẫn chỉ nằm trên trình duyệt này.
  const S = localStorage, k = reg.key_slots.GEMINI_API_KEY.storage;
  if (S.getItem("pt_gkey") && !S.getItem(k)) S.setItem(k, S.getItem("pt_gkey"));
} catch (e) { /* localStorage bị chặn: bỏ qua */ }

window.PT_REG = reg;
window.PiToonProviders = {
  registry: () => reg,
  create: (o = {}) => PV.createProviders({ registry: reg, keys: PV.keysFromStorage(reg, localStorage), ...o }),
  keysFromStorage: PV.keysFromStorage,
  profileModels: PV.profileModels,
  checkProfileReady: PV.checkProfileReady,
  stageStatus: PV.stageStatus,
  resolveImageModel: PV.resolveImageModel,
  estimateEpisode: PV.estimateEpisode,
  splitSfx: PV.splitSfx,
  estimateCost: PV.estimateCost,
  formatPrice: PV.formatPrice,
  checkKlingInputs: PV.checkKlingInputs,
  klingTargetSize: PV.klingTargetSize,
  LicenseGateError: PV.LicenseGateError,
};
window.dispatchEvent(new Event("pitoon-providers"));
try { if (typeof P !== "undefined" && P && typeof render === "function") render(); } catch (e) { /* app chưa sẵn sàng */ }
