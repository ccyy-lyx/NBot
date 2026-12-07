/**
 * 家庭成员公开基础档案管理白卡片（apps/web）
 * 职责：维护每位家庭成员的称呼、饮食忌口、偏好、生活习惯与生日/纪念日（importantDates），供家庭群与助手共享参考。
 */
import { Pencil, Plus, Save, Trash2, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { MemberProfileDto } from '@nbot/shared';
import { useAuth } from '../context/AuthContext';
import { ApiClientError } from '../lib/api';

interface DateItem {
  label: string;
  date: string;
}

export function MemberProfileCard() {
  const { api } = useAuth();
  const [profiles, setProfiles] = useState<MemberProfileDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [nickname, setNickname] = useState('');
  const [dietaryNotes, setDietaryNotes] = useState('');
  const [preferences, setPreferences] = useState('');
  const [habits, setHabits] = useState('');
  const [importantDates, setImportantDates] = useState<DateItem[]>([]);
  const [newDateLabel, setNewDateLabel] = useState('');
  const [newDateVal, setNewDateVal] = useState('');
  const savingRef = useRef(false);

  const loadProfiles = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await api.listProfiles();
      setProfiles(Array.isArray(res?.items) ? res.items : []);
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError ? err.userMessage : '读取成员档案失败'
      );
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void loadProfiles();
  }, [loadProfiles]);

  const startEdit = (p: MemberProfileDto) => {
    setEditingId(p.userId);
    setNickname(p.nickname);
    setDietaryNotes(p.dietaryNotes);
    setPreferences(p.preferences);
    setHabits(p.habits);
    setImportantDates(Array.isArray(p.importantDates) ? [...p.importantDates] : []);
    setNewDateLabel('');
    setNewDateVal('');
    setErrorMsg(null);
  };

  const addImportantDate = () => {
    const label = newDateLabel.trim();
    const date = newDateVal.trim();
    if (!label || !date) return;
    setImportantDates((prev) => [...prev, { label, date }]);
    setNewDateLabel('');
    setNewDateVal('');
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!editingId || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setErrorMsg(null);
    try {
      const pendingDates =
        newDateLabel.trim() && newDateVal.trim()
          ? [
              ...importantDates,
              { label: newDateLabel.trim(), date: newDateVal.trim() },
            ]
          : importantDates;
      const updated = await api.updateProfile(editingId, {
        nickname: nickname.trim(),
        dietaryNotes: dietaryNotes.trim(),
        preferences: preferences.trim(),
        habits: habits.trim(),
        importantDates: pendingDates,
      });
      setProfiles((prev) =>
        prev.map((p) => (p.userId === updated.userId ? updated : p))
      );
      setEditingId(null);
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError ? err.userMessage : '更新档案失败'
      );
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <section
      className="rounded-3xl border p-5 flex flex-col gap-4"
      style={{
        backgroundColor: 'var(--card-bg)',
        borderColor: 'var(--border)',
      }}
    >
      <div>
        <h3 className="text-sm font-bold">家庭成员公开基础档案</h3>
        <p className="text-xs mt-0.5" style={{ color: 'var(--muted)' }}>
          记录称呼、饮食忌口、生日/纪念日与生活习惯，家庭群与助手推荐时会自动参考
        </p>
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="rounded-xl px-3 py-2 text-xs"
          style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
        >
          {errorMsg}
        </div>
      )}

      {loading ? (
        <p className="text-xs" style={{ color: 'var(--muted)' }}>
          正在读取成员档案...
        </p>
      ) : profiles.length === 0 ? (
        <p className="text-xs" style={{ color: 'var(--muted)' }}>
          暂无成员公开档案。
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {profiles.map((p) => (
            <div
              key={p.userId}
              className="px-3.5 py-3 rounded-2xl text-xs flex flex-col gap-2"
              style={{ backgroundColor: 'var(--subtle-bg)' }}
            >
              {editingId === p.userId ? (
                <form onSubmit={handleSave} className="flex flex-col gap-2">
                  <div className="font-semibold">{p.displayName}</div>
                  <input
                    type="text"
                    placeholder="家庭称呼"
                    value={nickname}
                    onChange={(e) => setNickname(e.target.value)}
                    className="px-2.5 py-1.5 rounded-lg border text-xs"
                    style={{
                      backgroundColor: 'var(--card-bg)',
                      borderColor: 'var(--border)',
                    }}
                  />
                  <input
                    type="text"
                    placeholder="饮食忌口（如：对海鲜过敏）"
                    value={dietaryNotes}
                    onChange={(e) => setDietaryNotes(e.target.value)}
                    className="px-2.5 py-1.5 rounded-lg border text-xs"
                    style={{
                      backgroundColor: 'var(--card-bg)',
                      borderColor: 'var(--border)',
                    }}
                  />
                  <input
                    type="text"
                    placeholder="口味与兴趣偏好"
                    value={preferences}
                    onChange={(e) => setPreferences(e.target.value)}
                    className="px-2.5 py-1.5 rounded-lg border text-xs"
                    style={{
                      backgroundColor: 'var(--card-bg)',
                      borderColor: 'var(--border)',
                    }}
                  />
                  <input
                    type="text"
                    placeholder="生活习惯"
                    value={habits}
                    onChange={(e) => setHabits(e.target.value)}
                    className="px-2.5 py-1.5 rounded-lg border text-xs"
                    style={{
                      backgroundColor: 'var(--card-bg)',
                      borderColor: 'var(--border)',
                    }}
                  />

                  {/* 生日与纪念日维护区（首版仅存储，不做定时推送） */}
                  <div className="flex flex-col gap-1.5 pt-1">
                    <span className="font-medium" style={{ color: 'var(--text-2)' }}>
                      生日 / 纪念日
                    </span>
                    {importantDates.map((d, idx) => (
                      <div
                        key={`${d.label}-${idx}`}
                        className="flex items-center justify-between gap-2 px-2.5 py-1 rounded-lg"
                        style={{ backgroundColor: 'var(--card-bg)' }}
                      >
                        <span>
                          {d.label}：{d.date}
                        </span>
                        <button
                          type="button"
                          aria-label={`移除重要日期 ${d.label}`}
                          onClick={() =>
                            setImportantDates((prev) =>
                              prev.filter((_, i) => i !== idx)
                            )
                          }
                          className="p-1 cursor-pointer"
                          style={{ color: 'var(--red)' }}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    ))}
                    <div className="flex gap-1.5">
                      <input
                        type="text"
                        placeholder="名称（如：生日）"
                        value={newDateLabel}
                        onChange={(e) => setNewDateLabel(e.target.value)}
                        className="flex-1 px-2 py-1 rounded-lg border text-xs"
                        style={{
                          backgroundColor: 'var(--card-bg)',
                          borderColor: 'var(--border)',
                        }}
                      />
                      <input
                        type="text"
                        placeholder="日期（如：05-18）"
                        value={newDateVal}
                        onChange={(e) => setNewDateVal(e.target.value)}
                        className="flex-1 px-2 py-1 rounded-lg border text-xs"
                        style={{
                          backgroundColor: 'var(--card-bg)',
                          borderColor: 'var(--border)',
                        }}
                      />
                      <button
                        type="button"
                        onClick={addImportantDate}
                        aria-label="添加生日或纪念日"
                        className="px-2 py-1 rounded-lg border cursor-pointer"
                        style={{
                          backgroundColor: 'var(--card-bg)',
                          borderColor: 'var(--border)',
                        }}
                      >
                        <Plus size={12} />
                      </button>
                    </div>
                  </div>

                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setEditingId(null)}
                      className="inline-flex items-center gap-1 px-3 py-1 rounded-full border cursor-pointer"
                      style={{ borderColor: 'var(--border)' }}
                    >
                      <X size={12} />
                      <span>取消</span>
                    </button>
                    <button
                      type="submit"
                      disabled={saving}
                      className="inline-flex items-center gap-1 px-3 py-1 rounded-full font-semibold cursor-pointer disabled:opacity-50"
                      style={{
                        backgroundColor: 'var(--ink-btn)',
                        color: 'var(--ink-btn-text)',
                      }}
                    >
                      <Save size={12} />
                      <span>保存档案</span>
                    </button>
                  </div>
                </form>
              ) : (
                <div className="flex items-start justify-between gap-2">
                  <div className="flex flex-col gap-0.5">
                    <div className="font-semibold">
                      {p.nickname || p.displayName}
                    </div>
                    <div style={{ color: 'var(--text-2)' }}>
                      忌口：{p.dietaryNotes || '暂无登记'} · 偏好：
                      {p.preferences || '暂无登记'}
                    </div>
                    {p.habits && (
                      <div style={{ color: 'var(--muted)' }}>
                        习惯：{p.habits}
                      </div>
                    )}
                    {Array.isArray(p.importantDates) &&
                      p.importantDates.length > 0 && (
                        <div style={{ color: 'var(--text-2)' }}>
                          重要日期：
                          {p.importantDates
                            .map((d) => `${d.label}（${d.date}）`)
                            .join('、')}
                        </div>
                      )}
                  </div>
                  <button
                    type="button"
                    aria-label={`编辑档案 ${p.displayName}`}
                    onClick={() => startEdit(p)}
                    className="p-1.5 rounded-lg cursor-pointer shrink-0"
                    style={{ backgroundColor: 'var(--card-bg)' }}
                  >
                    <Pencil size={13} />
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
