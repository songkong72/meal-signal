/** PC 시험용 서버: 앱 화면과 가족 연결, 자동 백업을 한 주소에서 보여 줍니다. 실제 서버(index.ts)와는 따로입니다. */
import { handleFamily, type FamilyEnv } from "./family";
export { FamilyHub } from "./family";
import { handleBackup, type BackupEnv } from "./backup";
export { BackupVault } from "./backup";

export default {
  async fetch(request: Request, env: FamilyEnv & BackupEnv): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/family/")) return handleFamily(request, env);
    if (path.startsWith("/backup/")) return handleBackup(request, env);
    return new Response("not found", { status: 404 });
  },
};
