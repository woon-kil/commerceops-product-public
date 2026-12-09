-- 카카오 로그인과 서버 세션. 기존 볼륨에도 반복 적용할 수 있도록 테이블이 있으면 건너뜁니다.
CREATE TABLE IF NOT EXISTS users (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  provider VARCHAR(20) NOT NULL,
  subject VARCHAR(64) NOT NULL,
  role ENUM('CUSTOMER', 'ADMIN') NOT NULL DEFAULT 'CUSTOMER',
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  last_login_at DATETIME(3) NOT NULL,
  UNIQUE KEY users_provider_subject (provider, subject)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS sessions (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  token_hash BINARY(32) NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  expires_at DATETIME(3) NOT NULL,
  UNIQUE KEY sessions_token_hash (token_hash),
  KEY sessions_user_id (user_id),
  KEY sessions_expires_at (expires_at),
  CONSTRAINT sessions_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 카카오 인가 요청의 일회성 state. 브라우저 쿠키 값의 해시와 만료 시각으로 묶습니다.
CREATE TABLE IF NOT EXISTS login_states (
  state_hash BINARY(32) PRIMARY KEY,
  browser_hash BINARY(32) NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  KEY login_states_expires_at (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
