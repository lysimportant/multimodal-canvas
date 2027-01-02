//! Local Windows resource check for optional desktop effects.

#[cfg(any(windows, test))]
const MEMORY_LIMIT_KIB: u64 = 8 * 1024 * 1024;
#[cfg(any(windows, test))]
const PARALLELISM_LIMIT: usize = 4;

#[cfg(any(windows, test))]
fn is_constrained(physical_memory_kib: Option<u64>, parallelism: Option<usize>) -> bool {
    physical_memory_kib.is_some_and(|kib| kib > 0 && kib <= MEMORY_LIMIT_KIB)
        || parallelism.is_some_and(|count| count > 0 && count <= PARALLELISM_LIMIT)
}

#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn GetPhysicallyInstalledSystemMemory(total_memory_kib: *mut u64) -> i32;
}

#[cfg(windows)]
pub fn constrained() -> bool {
    let mut total_memory_kib = 0;
    // SAFETY: The Windows API writes one u64 to this initialized, writable location.
    let read_memory = unsafe { GetPhysicallyInstalledSystemMemory(&mut total_memory_kib) };
    let physical_memory_kib = (read_memory != 0).then_some(total_memory_kib);
    let parallelism = std::thread::available_parallelism().ok().map(|n| n.get());
    is_constrained(physical_memory_kib, parallelism)
}

#[cfg(not(windows))]
pub fn constrained() -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn physical_memory_limit_is_inclusive() {
        assert!(is_constrained(Some(MEMORY_LIMIT_KIB - 1), Some(8)));
        assert!(is_constrained(Some(MEMORY_LIMIT_KIB), Some(8)));
        assert!(!is_constrained(Some(MEMORY_LIMIT_KIB + 1), Some(8)));
    }

    #[test]
    fn parallelism_limit_is_inclusive() {
        let high_memory = Some(MEMORY_LIMIT_KIB + 1);
        assert!(is_constrained(high_memory, Some(3)));
        assert!(is_constrained(high_memory, Some(4)));
        assert!(!is_constrained(high_memory, Some(5)));
    }

    #[test]
    fn unknown_resources_do_not_trigger_their_thresholds() {
        assert!(!is_constrained(None, None));
        assert!(!is_constrained(Some(0), Some(0)));
        assert!(!is_constrained(None, Some(5)));
        assert!(!is_constrained(Some(MEMORY_LIMIT_KIB + 1), None));
        assert!(is_constrained(None, Some(4)));
        assert!(is_constrained(Some(MEMORY_LIMIT_KIB), None));
    }
}
