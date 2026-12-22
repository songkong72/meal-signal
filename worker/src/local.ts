/** PC 시험용 서버: 앱 화면과 가족 연결을 한 주소에서 보여 줍니다. 실제 서버(index.ts)와는 따로입니다. */
import { handleFamily, type FamilyEnv } from "./family";
export { FamilyHub } from "./family";

export default {
  async fetch(request: Request, env: FamilyEnv): Promise<Response> {
    if (new URL(request.url).pathname.startsWith("/family/")) return handleFamily(request, env);
    return new Response("not found", { status: 404 });
  },
};
