export function uploadSubmission(url, form, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const uncertain = () => reject(new Error("제출 결과를 확인하지 못했습니다. 다시 제출하기 전에 제출 내역을 확인하세요."));
    xhr.upload.onprogress = event => {
      if (event.lengthComputable && event.total > 0) onProgress(Math.round(event.loaded / event.total * 100));
    };
    xhr.onerror = xhr.onabort = xhr.ontimeout = uncertain;
    xhr.onload = () => {
      if (xhr.status === 401) {
        window.location.href = `/auth/api/login?redirect=${encodeURIComponent(window.location.pathname)}`;
        return reject(new Error("인증이 필요합니다."));
      }
      if (xhr.status >= 400) return reject(new Error(xhr.responseText || `업로드 실패 (${xhr.status})`));
      if (xhr.status !== 200) return uncertain();
      try {
        const receipt = JSON.parse(xhr.responseText);
        if (!Number.isSafeInteger(receipt?.id) || receipt.id <= 0 || !receipt.submitted_at) return uncertain();
        resolve(receipt);
      } catch {
        uncertain();
      }
    };
    xhr.open("POST", url);
    xhr.send(form);
  });
}
