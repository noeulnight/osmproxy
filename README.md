# osmproxy

Express 기반 OpenStreetMap 타일 프록시입니다.

## 요구사항

- Node.js 20 이상
- 접근 가능한 S3 호환 스토리지

## 설치

```bash
npm install
cp .env.example .env
```

## 환경변수

| 이름                  | 설명                               | 기본값           |
| --------------------- | ---------------------------------- | ---------------- |
| `PORT`                | 서버 포트                          | `3000`           |
| `AWS_REGION`          | S3 리전                            | `ap-northeast-2` |
| `S3_BUCKET`           | 캐시를 저장할 버킷 이름            | 없음, 필수       |
| `S3_ENDPOINT`         | S3 호환 스토리지 엔드포인트        | 없음             |
| `S3_FORCE_PATH_STYLE` | path-style 주소 강제 여부          | `false`          |
| `PROXY_MAPS`          | `맵이름=원본URL` 목록, 쉼표로 구분 | 없음, 필수       |

예시:

```env
PORT=3000
AWS_REGION=ap-northeast-2
S3_BUCKET=your-tile-bucket
S3_ENDPOINT=
S3_FORCE_PATH_STYLE=false
PROXY_MAPS=base=https://tile.openstreetmap.org,satellite=https://tiles.example.com/satellite
```

## 실행

개발 모드:

```bash
npm run dev
```

빌드 및 실행:

```bash
npm run build
npm start
```

테스트:

```bash
npm test
```

## API

### 상태 확인

```http
GET /health
```

응답 예시:

```json
{
  "ok": true,
  "maps": ["base", "satellite"]
}
```

### 타일 조회

```http
GET /tiles/:map/:z/:x/:y.:ext
```

예시:

```http
GET /tiles/base/1/2/3.png
```

동작 순서:

1. `:map`이 `PROXY_MAPS`에 있는지 확인합니다.
2. S3에서 `:map/:z/:x/:y.:ext` 키를 조회합니다.
3. 캐시 미스면 원본 서버에서 가져와 S3에 저장합니다.
4. 타일 본문과 캐시 헤더를 응답합니다.

### 캐시 메타데이터 조회

```http
GET /tiles/:map/:z/:x/:y.:ext/info
```

예시:

```http
GET /tiles/base/1/2/3.png/info
```

캐시가 있으면 S3 메타데이터를 포함해 응답하고, 없으면 `cached: false`를 반환합니다.

## 라이선스

[MIT](./LICENSE)
