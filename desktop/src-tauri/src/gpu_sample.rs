//! GPU process memory sampling for the isolated Windows smoke test.

use std::{
    collections::{HashMap, HashSet},
    ffi::c_void,
    mem::{align_of, size_of, size_of_val},
    ptr, slice,
};

type Handle = *mut c_void;

const PDH_MORE_DATA: u32 = 0x8000_07D2;
const PDH_FMT_LARGE: u32 = 0x0000_0400;
const PDH_FMT_NOSCALE: u32 = 0x0000_1000;
const PDH_FMT_NOCAP100: u32 = 0x0000_8000;

#[repr(C)]
union CounterValue {
    large: i64,
    double: f64,
    text: *const u16,
}

#[repr(C)]
struct CounterItem {
    name: *const u16,
    status: u32,
    value: CounterValue,
}

#[link(name = "pdh")]
extern "system" {
    fn PdhOpenQueryW(source: *const u16, user_data: usize, query: *mut Handle) -> u32;
    fn PdhAddEnglishCounterW(
        query: Handle,
        path: *const u16,
        user_data: usize,
        counter: *mut Handle,
    ) -> u32;
    fn PdhCollectQueryData(query: Handle) -> u32;
    fn PdhGetFormattedCounterArrayW(
        counter: Handle,
        format: u32,
        byte_count: *mut u32,
        item_count: *mut u32,
        items: *mut CounterItem,
    ) -> u32;
    fn PdhCloseQuery(query: Handle) -> u32;
}

struct Query(Handle);

impl Query {
    fn add_counter(&self, path: &str) -> Option<Handle> {
        let path: Vec<u16> = path.encode_utf16().chain([0]).collect();
        let mut counter = ptr::null_mut();
        let status = unsafe { PdhAddEnglishCounterW(self.0, path.as_ptr(), 0, &mut counter) };
        (status == 0 && !counter.is_null()).then_some(counter)
    }
}

impl Drop for Query {
    fn drop(&mut self) {
        // Closing a PDH query also releases its counters.
        unsafe { PdhCloseQuery(self.0) };
    }
}

pub struct GpuSampler {
    query: Query,
    dedicated: Handle,
    shared: Handle,
    buffer: Vec<u64>,
}

impl GpuSampler {
    pub fn new() -> Option<Self> {
        let mut handle = ptr::null_mut();
        let status = unsafe { PdhOpenQueryW(ptr::null(), 0, &mut handle) };
        if status != 0 || handle.is_null() {
            return None;
        }
        let query = Query(handle);
        let dedicated = query.add_counter(r"\GPU Process Memory(*)\Dedicated Usage")?;
        let shared = query.add_counter(r"\GPU Process Memory(*)\Shared Usage")?;
        Some(Self {
            query,
            dedicated,
            shared,
            buffer: Vec::new(),
        })
    }

    /// Return (dedicated, shared) bytes charged to the given processes.
    /// Processes without GPU allocations can be absent from both counters.
    /// A shared resource can be charged by Windows to more than one process.
    pub fn sample(&mut self, pids: &[u32]) -> Option<(u64, u64)> {
        let pids: HashSet<_> = pids.iter().copied().collect();
        if pids.is_empty() || unsafe { PdhCollectQueryData(self.query.0) } != 0 {
            return None;
        }
        let sample = read_counter(self.dedicated, &mut self.buffer, &pids).and_then(|dedicated| {
            let shared = read_counter(self.shared, &mut self.buffer, &pids)?;
            sum_usage(dedicated, shared)
        });
        // PDH returns all instances. Retain the buffer allocation without retaining its rows.
        self.buffer.fill(0);
        sample
    }
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
struct Instance {
    pid: u32,
    luid: u64,
    physical: u32,
}

impl Instance {
    fn parse(name: &str) -> Option<Self> {
        let name = name.split('#').next()?;
        let (pid, adapter) = name.strip_prefix("pid_")?.split_once("_luid_")?;
        let (luid, physical) = adapter.split_once("_phys_")?;
        let luid = luid.strip_prefix("0x")?;
        let luid = match luid.split_once("_0x") {
            Some((high, low)) => {
                let high = u32::from_str_radix(high, 16).ok()?;
                let low = u32::from_str_radix(low, 16).ok()?;
                (u64::from(high) << 32) | u64::from(low)
            }
            None => u64::from_str_radix(luid, 16).ok()?,
        };
        Some(Self {
            pid: pid.parse().ok()?,
            luid,
            physical: physical.parse().ok()?,
        })
    }
}

type Usage = HashMap<Instance, u64>;

fn sum_usage(dedicated: Usage, shared: Usage) -> Option<(u64, u64)> {
    if dedicated.is_empty() || dedicated.len() != shared.len() {
        return None;
    }
    dedicated
        .into_iter()
        .try_fold((0u64, 0u64), |(d_sum, s_sum), (instance, d_bytes)| {
            Some((
                d_sum.checked_add(d_bytes)?,
                s_sum.checked_add(*shared.get(&instance)?)?,
            ))
        })
}

fn matching_usage(
    rows: impl IntoIterator<Item = (Instance, Option<u64>)>,
    pids: &HashSet<u32>,
) -> Option<Usage> {
    let mut usage = Usage::new();
    for (instance, bytes) in rows {
        if pids.contains(&instance.pid) {
            let bytes = bytes?;
            if usage
                .insert(instance, bytes)
                .is_some_and(|prior| prior != bytes)
            {
                return None;
            }
        }
    }
    Some(usage)
}

fn read_counter(handle: Handle, buffer: &mut Vec<u64>, pids: &HashSet<u32>) -> Option<Usage> {
    const { assert!(align_of::<u64>() >= align_of::<CounterItem>()) };
    let format = PDH_FMT_LARGE | PDH_FMT_NOSCALE | PDH_FMT_NOCAP100;
    for _ in 0..3 {
        let capacity = buffer.len().checked_mul(size_of::<u64>())?;
        let mut byte_count = capacity.try_into().ok()?;
        let mut item_count = 0;
        let items = if buffer.is_empty() {
            ptr::null_mut()
        } else {
            buffer.as_mut_ptr().cast()
        };
        let mut status = unsafe {
            PdhGetFormattedCounterArrayW(handle, format, &mut byte_count, &mut item_count, items)
        };
        if status == PDH_MORE_DATA && !items.is_null() {
            // PDH only guarantees the required size when queried with a zero-size buffer.
            byte_count = 0;
            status = unsafe {
                PdhGetFormattedCounterArrayW(
                    handle,
                    format,
                    &mut byte_count,
                    &mut item_count,
                    ptr::null_mut(),
                )
            };
        }
        let written = byte_count as usize;
        if status == PDH_MORE_DATA && written > capacity {
            let words = written.div_ceil(size_of::<u64>());
            buffer.try_reserve_exact(words - buffer.len()).ok()?;
            buffer.resize(words, 0);
        } else if status == 0 {
            return counter_usage(buffer, written, item_count as usize, pids);
        } else {
            return None;
        }
    }
    None
}

fn counter_usage(
    buffer: &[u64],
    written: usize,
    count: usize,
    pids: &HashSet<u32>,
) -> Option<Usage> {
    let records_size = count.checked_mul(size_of::<CounterItem>())?;
    if records_size > written || written > size_of_val(buffer) {
        return None;
    }
    let start = buffer.as_ptr();
    // PDH returns an aligned array followed by the UTF-16 strings its name pointers reference.
    let records = unsafe { slice::from_raw_parts(start.cast::<CounterItem>(), count) };
    let rows = records.iter().filter_map(|record| {
        let offset = (record.name as usize).checked_sub(start as usize)?;
        if offset < records_size || offset >= written || offset % size_of::<u16>() != 0 {
            return None;
        }
        let name = unsafe {
            slice::from_raw_parts(start.cast::<u16>().add(offset / 2), (written - offset) / 2)
        };
        let end = name.iter().position(|&unit| unit == 0)?;
        let name = String::from_utf16(&name[..end]).ok()?;
        let instance = Instance::parse(&name)?;
        // PDH_CSTATUS_VALID_DATA (0) and PDH_CSTATUS_NEW_DATA (1) both carry valid values.
        let value = if record.status <= 1 {
            u64::try_from(unsafe { record.value.large }).ok()
        } else {
            None
        };
        Some((instance, value))
    });
    matching_usage(rows, pids)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn instance(name: &str) -> Instance {
        Instance::parse(name).expect("GPU process memory instance")
    }

    #[test]
    fn matches_the_complete_pid_and_sums_distinct_adapters_and_processes() {
        let first = instance("pid_42_luid_0x00000000_0x0000ABCD_phys_0");
        let second = instance("pid_42_luid_0x00000000_0x0000ABCD_phys_1");
        let third = instance("pid_13_luid_0x00010000_0x00001234_phys_0");
        let duplicate = instance("pid_42_luid_0x000000000000ABCD_phys_0#1");
        let unrelated = instance("pid_420_luid_0x00000000_0x0000ABCD_phys_0");
        let pids = HashSet::from([42, 13, 42, 88]);
        let dedicated = matching_usage(
            [
                (first, Some(11)),
                (second, Some(20)),
                (third, Some(30)),
                (duplicate, Some(11)),
                (unrelated, Some(1000)),
            ],
            &pids,
        )
        .unwrap();
        let shared = matching_usage(
            [(third, Some(4)), (second, Some(0)), (first, Some(2))],
            &pids,
        )
        .unwrap();
        assert_eq!(sum_usage(dedicated, shared), Some((61, 6)));
        assert!(Instance::parse("_Total").is_none());
    }

    #[test]
    fn reports_missing_or_incomplete_samples_without_inventing_zeroes() {
        let first = instance("pid_42_luid_0x00000000_0x0000ABCD_phys_0");
        let other = instance("pid_42_luid_0x00000000_0x00001234_phys_0");
        let pids = HashSet::from([42]);
        assert!(matching_usage([(first, None)], &pids).is_none());
        assert!(matching_usage([(first, Some(1)), (first, Some(2))], &pids).is_none());
        assert_eq!(sum_usage(Usage::new(), Usage::new()), None);
        assert_eq!(sum_usage(Usage::from([(first, 0)]), Usage::new()), None);
        assert_eq!(
            sum_usage(Usage::from([(first, 0)]), Usage::from([(other, 0)])),
            None
        );
        assert_eq!(
            sum_usage(Usage::from([(first, 0)]), Usage::from([(first, 0)])),
            Some((0, 0))
        );
    }
}
