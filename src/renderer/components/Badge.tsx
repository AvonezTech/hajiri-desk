import React from 'react';

type Tone = 'neutral' | 'teal' | 'emerald' | 'amber' | 'crimson';

const TONE_CLASSES: Record<Tone, string> = {
  neutral: 'bg-[#EEF2F6] text-[#3B4B5C] border-[#D8E0E9]',
  teal: 'bg-[#ECFEFF] text-[#0E7490] border-[#BAE6FD]',
  emerald: 'bg-[#F0FDF4] text-[#15803D] border-[#BBF7D0]',
  amber: 'bg-[#FFFBEB] text-[#B45309] border-[#FDE68A]',
  crimson: 'bg-[#FEF2F2] text-[#B91C1C] border-[#FECACA]',
};

const DOT_CLASSES: Record<Tone, string> = {
  neutral: 'bg-[#64748B]',
  teal: 'bg-[#0E7490]',
  emerald: 'bg-[#16A34A]',
  amber: 'bg-[#D97706]',
  crimson: 'bg-[#DC2626]',
};

export function Badge({
  children,
  tone = 'neutral',
  dot = false,
  className = '',
}: {
  children: React.ReactNode;
  tone?: Tone;
  dot?: boolean;
  className?: string;
}) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs font-medium leading-tight ${TONE_CLASSES[tone]} ${className}`}
    >
      {dot && <span className={`h-1.5 w-1.5 rounded-full ${DOT_CLASSES[tone]}`} />}
      {children}
    </span>
  );
}
