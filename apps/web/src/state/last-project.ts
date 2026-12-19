const PROJECT_STORAGE_KEY = 'multimodal-canvas:project-id';

/** 最近项目只是导航偏好，存储不可用或已满不能阻断项目创建、加载和草稿恢复。 */
export function readLastProjectId(): string | null {
  try {
    return localStorage.getItem(PROJECT_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function rememberProject(projectId: string): void {
  try {
    localStorage.setItem(PROJECT_STORAGE_KEY, projectId);
  } catch {
    // 下次从项目列表进入即可。
  }
}

export function clearRememberedProject(projectId?: string): void {
  try {
    if (!projectId || localStorage.getItem(PROJECT_STORAGE_KEY) === projectId) {
      localStorage.removeItem(PROJECT_STORAGE_KEY);
    }
  } catch {
    // 忽略存储不可用场景。
  }
}
