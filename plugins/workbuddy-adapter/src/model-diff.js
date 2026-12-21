/* 测试与 Node 侧转出口：单一实现在 ui/model-diff.js(宿主 /plugin-ui 静态服务只服务 ui/ 下文件,
 * 浏览器模块图只能解析 ui/ 内相对导入;src/ 侧经本文件复用同一实现,避免双份漂移)。 */
export { computeModelDiff, parseResourceLines, unionModelIds } from '../ui/model-diff.js';
