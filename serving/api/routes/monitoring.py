"""[모니터링 탭] Grafana 화면 접근 확인 (nginx auth_request 가 /_internal/grafana-auth 로 부른다). 화면: zerodefect-ui.html iframe"""
from fastapi import APIRouter, Depends, HTTPException, Response

from deps import get_current_user

router = APIRouter()


@router.get("/auth/grafana-proxy", include_in_schema=False)
def authorize_grafana(
    user: tuple[int, str] = Depends(get_current_user),
) -> Response:
    user_id, role = user
    if role not in {"admin", "worker"}:
        raise HTTPException(status_code=403, detail="Grafana 접근 권한이 없습니다.")
    return Response(
        status_code=204,
        headers={"X-DefectCatch-User": f"defectcatch-{user_id}"},
    )
