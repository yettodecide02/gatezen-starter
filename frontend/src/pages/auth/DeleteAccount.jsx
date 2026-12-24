import axios from "axios";
import { useState } from "react";
import { Link } from "react-router-dom";
import {
  FiMail,
  FiKey,
  FiTrash2,
  FiCheckCircle,
  FiAlertCircle,
  FiArrowLeft,
} from "react-icons/fi";

export default function DeleteAccount() {
  const [email, setEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [stage, setStage] = useState("email"); // "email" | "otp" | "deleted"
  const [loading, setLoading] = useState(false);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");

  const apiUrl = import.meta.env.VITE_API_URL;

  const sendOtp = async (e) => {
    if (e) e.preventDefault();
    setMsg("");
    setErr("");

    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      setErr("Email is required");
      return;
    }

    setLoading(true);
    try {
      const res = await axios.post(`${apiUrl}/auth/delete-account/send-otp`, {
        email: trimmedEmail,
      });
      setMsg(res?.data?.message || "OTP sent to your email.");
      setStage("otp");
    } catch (error) {
      const status = error?.response?.status;
      const serverMsg = error?.response?.data?.message;
      if (status === 404) {
        setErr(serverMsg || "Account not present");
      } else {
        setErr(serverMsg || error?.message || "Failed to send OTP");
      }
    } finally {
      setLoading(false);
    }
  };

  const verifyAndDelete = async (e) => {
    e.preventDefault();
    setMsg("");
    setErr("");

    const trimmedOtp = otp.trim();
    if (!trimmedOtp) {
      setErr("Please enter the verification code");
      return;
    }

    setLoading(true);
    try {
      const res = await axios.post(`${apiUrl}/auth/delete-account`, {
        email: email.trim(),
        otp: trimmedOtp,
      });
      setMsg(res?.data?.message || "Account deleted");
      setStage("deleted");
    } catch (error) {
      const status = error?.response?.status;
      const serverMsg = error?.response?.data?.message;
      if (status === 404) {
        setErr(serverMsg || "Account not present");
      } else {
        setErr(serverMsg || error?.message || "Failed to delete account");
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-gradient-to-br from-blue-50 via-indigo-50 to-purple-50 flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-white rounded-2xl shadow-xl p-8">
        <div className="flex items-center gap-4 mb-6">
          <div className="w-14 h-14 bg-gradient-to-br from-red-500 to-rose-600 rounded-xl flex items-center justify-center text-white font-bold text-xl shadow-lg">
            <FiTrash2 size={24} />
          </div>
          <div>
            <div className="text-2xl font-bold text-gray-900">
              Delete Account
            </div>
            <div className="text-sm text-gray-500">
              GateZen Account Removal
            </div>
          </div>
        </div>

        {stage === "email" && (
          <form onSubmit={sendOtp} className="space-y-5">
            <p className="text-sm text-gray-600">
              Enter your account email address. We will send a one-time
              verification code to confirm deletion.
            </p>

            <div className="relative">
              <div className="absolute left-4 top-1/2 -translate-y-1/2 text-gray-400">
                <FiMail size={20} />
              </div>
              <input
                type="email"
                placeholder="Your account email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                autoFocus
                className="w-full pl-12 pr-4 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-red-500 focus:border-transparent outline-none transition"
              />
            </div>

            <button
              type="submit"
              disabled={loading}
              className="w-full bg-gradient-to-r from-red-600 to-rose-600 text-white py-3 rounded-lg font-semibold hover:from-red-700 hover:to-rose-700 disabled:opacity-50 disabled:cursor-not-allowed transition shadow-lg hover:shadow-xl"
            >
              {loading ? "Sending OTP…" : "Send Verification Code"}
            </button>
          </form>
        )}

        {stage === "otp" && (
          <form onSubmit={verifyAndDelete} className="space-y-5">
            <div className="bg-amber-50 border border-amber-200 text-amber-800 px-4 py-3 rounded-lg text-sm">
              This action is permanent and cannot be undone. Enter the OTP sent
              to <span className="font-semibold">{email.trim()}</span>.
            </div>

            <div className="relative">
              <div className="absolute left-4 top-1/2 -translate-y-1/2 text-gray-400">
                <FiKey size={20} />
              </div>
              <input
                type="text"
                inputMode="numeric"
                placeholder="Enter 6-digit OTP"
                value={otp}
                onChange={(e) => setOtp(e.target.value)}
                required
                autoFocus
                className="w-full pl-12 pr-4 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-red-500 focus:border-transparent outline-none transition"
              />
            </div>

            <button
              type="submit"
              disabled={loading}
              className="w-full bg-gradient-to-r from-red-600 to-rose-600 text-white py-3 rounded-lg font-semibold hover:from-red-700 hover:to-rose-700 disabled:opacity-50 disabled:cursor-not-allowed transition flex items-center justify-center gap-2 shadow-lg hover:shadow-xl"
            >
              {loading ? (
                "Verifying & Deleting…"
              ) : (
                <>
                  <FiTrash2 size={18} /> Verify & Delete Account
                </>
              )}
            </button>

            <div className="flex items-center justify-between text-sm">
              <button
                type="button"
                disabled={loading}
                onClick={() => {
                  setOtp("");
                  setMsg("");
                  setErr("");
                  setStage("email");
                }}
                className="text-gray-600 hover:text-gray-800 font-medium"
              >
                Change email
              </button>
              <button
                type="button"
                disabled={loading}
                onClick={() => sendOtp()}
                className="text-blue-600 hover:text-blue-700 font-medium"
              >
                Resend OTP
              </button>
            </div>
          </form>
        )}

        {stage === "deleted" && (
          <div className="space-y-5 text-center py-2">
            <div className="flex justify-center text-green-600">
              <FiCheckCircle size={48} />
            </div>
            <div className="text-xl font-bold text-gray-900">
              Account Deleted
            </div>
            <p className="text-sm text-gray-600">
              The account for{" "}
              <span className="font-semibold">{email.trim()}</span> has been
              deleted. A confirmation email has been sent to your address.
            </p>
          </div>
        )}

        {msg && stage !== "deleted" && (
          <div className="mt-4 bg-green-50 border border-green-200 text-green-700 px-4 py-3 rounded-lg text-sm flex items-center gap-2">
            <FiCheckCircle className="shrink-0" size={18} />
            <span>{msg}</span>
          </div>
        )}

        {err && (
          <div className="mt-4 bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-lg text-sm flex items-center gap-2">
            <FiAlertCircle className="shrink-0" size={18} />
            <span>{err}</span>
          </div>
        )}

        <div className="text-center text-gray-600 text-sm pt-5 mt-6 border-t border-gray-200">
          <Link
            to="/"
            className="inline-flex items-center gap-1.5 text-blue-600 hover:text-blue-700 font-semibold"
          >
            <FiArrowLeft size={16} /> Back to Sign In
          </Link>
        </div>
      </div>
    </div>
  );
}
