const form = document.getElementById("signup-form");
const username = document.getElementById("username");
const displayName = document.getElementById("display-name");
const password = document.getElementById("password");
const button = form.querySelector('button[type="submit"]');
const modeButton = document.getElementById("auth-mode");
const feedback = document.getElementById("auth-message");
let signup = false;

function message(value = "") {
  feedback.textContent = value;
  feedback.hidden = !value;
}

function showForm(register) {
  signup = register;
  document.getElementById("signup-title").textContent = register ? "사용자 등록" : "로그인";
  document.getElementById("auth-intro").textContent = register
    ? "시스템에서 사용할 아이디와 이름을 등록하세요."
    : "등록한 아이디와 비밀번호를 입력하세요.";
  document.getElementById("auth-submit-text").textContent = register ? "사용자 등록" : "로그인";
  document.getElementById("name-row").hidden = !register;
  document.getElementById("password-hint").hidden = !register;
  modeButton.textContent = register ? "로그인으로 돌아가기" : "사용자 등록";
  displayName.required = register;
  displayName.disabled = !register;
  if (!register) displayName.value = "";
  password.autocomplete = register ? "new-password" : "current-password";
  password.value = "";
}

async function request(path, body) {
  const response = await fetch("/api/auth/" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.message ?? "요청을 처리하지 못했습니다.");
  }
}

modeButton.addEventListener("click", () => {
  showForm(!signup);
  message();
  username.focus();
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (button.disabled) return;
  const values = { username: username.value, password: password.value };
  if (signup) values.name = displayName.value;
  button.disabled = true;
  modeButton.disabled = true;
  message();
  try {
    await request(signup ? "signup" : "login", values);
    if (signup) {
      showForm(false);
      message("가입했습니다. 등록한 아이디와 비밀번호로 로그인해 주세요.");
      password.focus();
    } else {
      location.replace("/workspace#home");
    }
  } catch (error) {
    message(error instanceof TypeError ? "이 PC의 서버에 연결할 수 없습니다." : error.message);
  } finally {
    password.value = "";
    button.disabled = false;
    modeButton.disabled = false;
  }
});

button.disabled = false;
modeButton.disabled = false;
