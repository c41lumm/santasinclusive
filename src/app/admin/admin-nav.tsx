'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Bell } from '@/components/icons';

export type NavItem = { href: string; label: string; bell?: number };

export function AdminNav({ items }: { items: NavItem[] }) {
  const path = usePathname();
  return (
    <nav aria-label="Admin">
      {items.map((i) => {
        const current = i.href === '/admin' ? path === '/admin' : path.startsWith(i.href);
        return (
          <Link key={i.href} href={i.href} aria-current={current ? 'page' : undefined}>
            {i.label}
            {i.bell ? <span className="nav-count"><Bell size={13} color="#fff" />{i.bell}<span className="visually-hidden"> new {i.bell === 1 ? 'cancellation' : 'cancellations'}</span></span> : null}
          </Link>
        );
      })}
    </nav>
  );
}
