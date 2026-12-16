"""검사 이미지 확인: 형식 · 크기가 맞지 않으면 ImageInputError (접수 API 와 Consumer 가 같이 쓴다)."""

from io import BytesIO

from PIL import Image, UnidentifiedImageError


class ImageInputError(Exception):
    def __init__(self, status_code, detail):
        super().__init__(detail)
        self.status_code = status_code


def validate_content_type(content_type):
    if content_type not in ("image/jpeg", "image/png"):
        raise ImageInputError(415, "JPEG 또는 PNG만 지원합니다.")


def validate_image(data, max_file_size):
    if not data:
        raise ImageInputError(400, "빈 파일입니다.")

    if len(data) > max_file_size:
        raise ImageInputError(413, "파일 크기 초과")

    try:
        with Image.open(BytesIO(data)) as image:
            if image.format not in ("JPEG", "PNG"):
                raise ValueError("지원하지 않는 이미지 형식")

            image.verify()
            width, height = image.size

            if image.size != (184, 597):
                raise ImageInputError(
                    422,
                    "이미지 크기가 맞지 않습니다. "
                    "필요 크기: 가로 184px × 세로 597px, "
                    f"입력 크기: 가로 {width}px × 세로 {height}px",
                )

    except (
        UnidentifiedImageError,
        OSError,
        ValueError,
        Image.DecompressionBombError,
    ):
        raise ImageInputError(400, "올바른 이미지가 아닙니다.")

    return width, height
