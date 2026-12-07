import { useState } from "react";
import type { FormEvent } from "react";
import { Navigate } from "react-router-dom";
import { can, roleLabels, roles } from "../../shared/domain";
import type { Role, User } from "../../shared/domain";
import { useAuth } from "../app/useAuth";
import { Badge, Empty, Loading, Message, PageTitle, Refresh } from "../components/ui";
import { api } from "../services/api";
import { useApi } from "../hooks/useApi";

const pageSize = 25;

interface UserListResponse {
  data: User[];
  meta: { total: number; page: number; pageSize: number };
}

interface InvitationResponse {
  data: User & { activationUrl: string };
}

export function UserManagementPage() {
  const { user: currentUser } = useAuth();
  const currentUserId = currentUser?.id ?? "";
  const [page, setPage] = useState(1);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("viewer");
  const [inviting, setInviting] = useState(false);
  const [busyUser, setBusyUser] = useState("");
  const [actionError, setActionError] = useState("");
  const [invitation, setInvitation] = useState<{
    email: string;
    activationUrl: string;
  } | null>(null);
  const result = useApi<UserListResponse>(
    `/users?page=${page}&pageSize=${pageSize}`,
  );

  if (!currentUser || !can(currentUser.role, "users.manage"))
    return <Navigate to="/403" replace />;

  async function inviteUser(targetEmail: string, targetRole: Role) {
    setActionError("");
    setInvitation(null);
    setInviting(true);
    try {
      const response = await api<InvitationResponse>("/users", {
        method: "POST",
        body: JSON.stringify({ email: targetEmail, role: targetRole }),
      });
      setInvitation({
        email: response.data.email,
        activationUrl: response.data.activationUrl,
      });
      setEmail("");
      setPage(1);
      result.refresh();
    } catch (error) {
      setActionError((error as Error).message);
    } finally {
      setInviting(false);
    }
  }

  async function submitInvitation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inviting || !email.trim()) return;
    await inviteUser(email.trim(), role);
  }

  async function deactivate(account: User) {
    if (
      account.id === currentUserId ||
      !window.confirm(
        `Deactivate ${account.email}? Their existing sessions will be revoked.`,
      )
    )
      return;
    setActionError("");
    setBusyUser(account.id);
    try {
      await api(`/users/${account.id}`, {
        method: "PATCH",
        body: JSON.stringify({ active: false }),
      });
      result.refresh();
    } catch (error) {
      setActionError((error as Error).message);
    } finally {
      setBusyUser("");
    }
  }

  const accounts = result.data?.data ?? [];
  const total = result.data?.meta.total ?? 0;
  const lastPage = Math.max(1, Math.ceil(total / pageSize));

  return (
    <>
      <PageTitle
        title="User management"
        action={<Refresh onClick={result.refresh} />}
      >
        Invite authorized personnel and manage access to this organization.
      </PageTitle>

      {actionError && <Message>{actionError}</Message>}

      {invitation && (
        <section className="panel panel-padding" aria-labelledby="invitation-title">
          <h2 id="invitation-title">Invitation ready for {invitation.email}</h2>
          <p>
            Share this one-time link privately with the intended recipient. It
            expires after 24 hours.
          </p>
          <label>
            Account activation link
            <input
              type="url"
              readOnly
              value={invitation.activationUrl}
              onFocus={(event) => event.currentTarget.select()}
            />
          </label>
        </section>
      )}

      <form className="panel editor-form" onSubmit={submitInvitation} aria-busy={inviting}>
        <h2>Invite personnel</h2>
        <p className="muted small-text">
          The recipient sets their name and password through the invitation
          link. Password recovery is not available; users can change passwords
          after signing in.
        </p>
        <div className="form-grid">
          <label>
            Email address
            <input
              type="email"
              name="email"
              autoComplete="email"
              maxLength={254}
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </label>
          <label>
            Assigned role
            <select
              name="role"
              value={role}
              onChange={(event) => setRole(event.target.value as Role)}
            >
              {roles.map((option) => (
                <option value={option} key={option}>
                  {roleLabels[option]}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="form-actions">
          <button className="button" disabled={inviting}>
            {inviting ? "Creating invitation..." : "Create invitation"}
          </button>
        </div>
      </form>

      <section className="panel" aria-labelledby="accounts-title">
        <div className="panel-padding panel-heading">
          <div>
            <h2 id="accounts-title">Organization accounts</h2>
            <p>{total} account{total === 1 ? "" : "s"}</p>
          </div>
        </div>
        {result.loading ? (
          <Loading />
        ) : result.error ? (
          <div className="panel-padding">
            <Message>{result.error}</Message>
            <Refresh onClick={result.refresh} />
          </div>
        ) : !accounts.length ? (
          <Empty title="No accounts found" />
        ) : (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Email</th>
                  <th scope="col">Role</th>
                  <th scope="col">Status</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {accounts.map((account) => (
                  <tr key={account.id}>
                    <td>{account.name}</td>
                    <td>{account.email}</td>
                    <td>{roleLabels[account.role]}</td>
                    <td>
                      <Badge value={account.active ? "active" : "disabled"} />
                    </td>
                    <td>
                      {account.active ? (
                        <button
                          className="button secondary"
                          disabled={
                            account.id === currentUserId ||
                            busyUser === account.id
                          }
                          title={
                            account.id === currentUserId
                              ? "You cannot deactivate your own account."
                              : undefined
                          }
                          onClick={() => void deactivate(account)}
                        >
                          {busyUser === account.id ? "Updating..." : "Deactivate"}
                        </button>
                      ) : (
                        <button
                          className="button secondary"
                          disabled={inviting}
                          onClick={() => void inviteUser(account.email, account.role)}
                        >
                          {inviting ? "Creating invitation..." : "Send new invitation"}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {!result.loading && !result.error && total > pageSize && (
          <div className="pagination">
            <span>
              Page {page} of {lastPage}
            </span>
            <div>
              <button
                className="button secondary"
                disabled={page <= 1}
                onClick={() => setPage((value) => Math.max(1, value - 1))}
              >
                Previous
              </button>
              <button
                className="button secondary"
                disabled={page >= lastPage}
                onClick={() => setPage((value) => Math.min(lastPage, value + 1))}
              >
                Next
              </button>
            </div>
          </div>
        )}
      </section>
    </>
  );
}
