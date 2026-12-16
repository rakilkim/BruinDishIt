import { parseErrorMessage, authFetch } from "./authHelpers.js";

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || "http://localhost:3000";

// Sending username and password to backend to create new user account
export async function signupUser({ username, password }) {
  const response = await fetch(`${API_BASE_URL}/api/auth/signup`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ username, password }),
  });

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response));
  }

  return response.json();
}

// Sending usr and pswd to backend to verify and log in user, return user data if success
export async function loginUser({ username, password }) {
  const response = await fetch(`${API_BASE_URL}/api/auth/login`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ username, password }),
  });

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response));
  }

  return response.json();
}


export async function updatePW({ currentPassword, newPassword }) {
  const body = JSON.stringify({
    currentPassword,
    newPassword
  });

  const response = await authFetch(`${API_BASE_URL}/api/auth/changePW`, {
    method: "PATCH",
    body,
  });

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response));
  }

  return response.json();
}

export async function deleteAccount() {
  const response = await authFetch(`${API_BASE_URL}/api/auth/deleteAccount`, {
    method: "DELETE",
  });

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response));
  }

  return response.json();
}

export async function getUserProfileAndReviews(userId) {
  // Pass the userId dynamically into the URL endpoint
  const response = await fetch(`${API_BASE_URL}/api/auth/user/${userId}`, {
    method: "GET",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
  });

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response));
  }

  return response.json();
}

export async function updateProfilePic(imageFile) {

  const body = new FormData();
  body.append("image", imageFile); // "image" matches upload.single("image") on the backend

  const response = await authFetch(`${API_BASE_URL}/api/auth/updateProfilePic`, {
    method: "PATCH",
    body,
  });

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response));
  }

  return response.json();
}