export async function openDashboard() {
  try {
    const response = await fetch("/api/auth/me", {
      cache: "no-store",
      credentials: "same-origin",
    });

    if (!response.ok) {
      window.location.assign("/login");
      return;
    }

    const { user } = await response.json();
    const destination =
      user?.role === "SUPER_ADMIN"
        ? "/admin"
        : user?.role === "EMPLOYEE"
          ? "/employee"
          : "/login";

    window.location.assign(destination);
  } catch {
    window.location.assign("/login");
  }
}
